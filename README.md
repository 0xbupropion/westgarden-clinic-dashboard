# 西園看診進度儀表板

像看股票一樣看西園醫院門診進度：藥局自己看，預估接下來處方量，並累積約一年紀錄做排班人力分析（例如哪位醫師人數通常較多、哪個星期時段最忙）。

- 前端：純靜態 PWA（GitHub Pages），可加入手機主畫面；每 60 秒重讀資料檔。
- 資料：GitHub Actions 每 15 分鐘自動抓取目前時段全部 21 科，寫入 `data/latest.json` 與 `data/snapshots/YYYY-MM.jsonl`；每時段結束後重建 `data/analytics.json`。
- 保留：快照保留 365 天，超過自動刪除；分析以完整保留期計算。

## 資料是怎麼串的（不是正式公開 API）

來源頁 https://www.westgarden.com.tw/query-schedule/ 背後沒有正式公開 API 文件；我們是直接串它查詢時實際送出的 AJAX 請求（2026-12-17 實測），不是模擬點擊、不是截圖：

```
POST https://www.westgarden.com.tw/process-reg
Content-Type: application/x-www-form-urlencoded

data[type]=progress
data[schAp]=1（上午）/ 2（下午）/ 3（夜診）
data[deptId]=科別代碼（見下表）
```

回傳不是 JSON，也不是 HTML 表格片段，而是 **XML DataSet**：`OpdProgress` 列含醫師（代碼前綴+姓名，程式依原頁面作法去掉前綴）、目前看診號（如「39號」，也可能是「已停診」）、未看診人數；`Notice` 含資料時間（到秒）。

實測結論：

- **不需登入、不需 nonce、不用 session/cookie、不用 reCAPTCHA token**（頁面有 reCAPTCHA 徽章，但查詢請求本身沒帶 token，多次查詢未跳挑戰）。程式絕不繞過 CAPTCHA：若回應疑似挑戰（403/429 或挑戰頁標記），整體停止、結束碼 2、不寫入、不重試。
- **伺服器端直接呼叫可行**（本機實測成功抓到夜診資料）。GitHub Actions 機房 IP 是否會被擋**尚未驗證**，部署後要先手動跑一次 workflow 確認；若被挑戰，不要繞過，改走其他執行環境（例如院內/家中一台常開主機排程跑同一支 `scripts/fetch.py` 再 push）。
- **瀏覽器不能直連**：實測回應沒有 `Access-Control-Allow-Origin` header，從 GitHub Pages 網域用 fetch 讀會被 CORS 擋。所以架構是「Actions 伺服器端抓 → commit 成 JSON → 前端讀同網域 JSON」，跟台股 App 同一套。
- 來源伺服器不穩定：約 2 成請求連線中斷（chunked 未結束就關閉）。程式循序逐科抓、間隔 1.2 秒、每科最多重試 1 次；單輪缺的科會記在 `department_status` 並在前端提示，下一輪（15 分鐘後）自動補齊。一輪 21 科約 100 秒。
- 一次只能查一個科別、一個時段，沒有「全部科別」、不能查日期/歷史。所以歷史只能從開始抓取那天起自己累積，無法回填過去。

科別代碼（取自查詢頁下拉選單）：一般外科 50、神經外科 53、泌尿科 54、骨科 52、大腸直腸外科 56、心血管外科 67、胸腔內科 15、心臟內科 14、家醫科 75、神經內科 20、腎臟內科 16、腸胃肝膽內科 13、過敏免疫風濕科 19、新陳代謝科 12、小兒科 30、婦產科 40、皮膚科 24、耳鼻喉科 71、眼科 70、復健科 73、身心科 21。

## 來源欄位限制（很重要）

來源只有：時段、科別、醫師、目前看診號、未看診人數、資料時間。**沒有**總掛號人數、最後一號、已看完人數、診間、醫師代碼、獨立狀態欄。

- 「估計總量指標」= 目前號 + 未看診人數的峰值，只是估計：跳號、未報到、臨時加掛、退掛都會讓它變動，不等於總掛號量。
- 處方量預估同理，只是依看診人數推的指標（不是每位病人都有處方、處方張數/品項數未知）。
- 醫師結束看診逾一小時後會從來源消失，未開始也不顯示；「已停診」無法區分暫時離開或已結束。
- 看診速度 = 目前號單調不遞減的最長區間（跨度 ≥10 分鐘）算號/小時；預估結束時間 = 最後出現時間 + 最後未看診 ÷ 速度。都是估計。

## 排程設計

| 工作 | 台灣時間 | UTC cron | 做什麼 |
|---|---|---|---|
| 抓取 | 08:45–13:30、13:45–18:30、17:45–23:00 每 15 分鐘 | 見 `fetch.yml` | 抓目前時段 21 科 → `latest.json`（含今日逐點 `today_series`）+ 追加 snapshot；有變更才 commit |
| 分析 | 13:40、18:40、23:10 | `40 5`、`40 10`、`10 15` | 由 snapshots 重建 `analytics.json` + 刪除超過 365 天快照 |

- 抓取窗口 = 上午 08:45–13:30、下午 13:45–18:30、夜診 17:45–23:00（夜診除皮膚科外通常看到晚上十點多，延長到真正結束；下午/夜診重疊段夜診優先）；非窗口程式自動跳過、不覆寫。前端另有時段結束推估：夜診 22:00 後非皮膚科標疑似已看完、皮膚科 23:00 後才標，上午 13:30／下午 18:30 後標時段已結束，隔天舊資料標最後快照；時段內逾 30 分鐘未更新標資料逾時警告、不誤標看完。無診時段（如週日）若連續無資料，不重複 commit。
- GitHub Actions cron 可能延遲數分鐘（尖峰時更久），所以「每 15 分鐘」是約略值；前端顯示資料時間，以那個為準。
- 公開 repo 的 Actions 免費額度足夠此頻率；若改私有 repo，請留意每月分鐘額度（每輪約 2 分鐘 × 每天約 58 輪）。

### 一年資料量與 commit 取捨

實測 snapshot 每行約 266 bytes，夜診每輪 7–9 位醫師。假設平均每輪 12 位醫師、每天 58 輪：

- 快照約 20 萬筆/年，JSONL 約 **54 MB/年**（每輪 8 位約 36 MB、20 位約 89 MB；週末/假日較少，實際再低）。
- Commit 約 58 次/天 ≈ **1.7 萬次/年**（分析另 3 次/天）。這是為了儀表板接近即時（15 分鐘粒度）的取捨；`analytics.json` 不每輪重寫（只在時段結束後），避免大檔反覆進版控。`daily_sessions` 只輸出最近 120 天控制體積，完整歷史在 snapshots，醫師排行/熱力圖/預估仍以完整一年計算。
- 注意：365 天清理只刪工作區檔案，git 歷史仍保留舊資料，repo 會逐年變大；約一年後建議封存舊 repo 或重建一個新 repo 重新累積（前端網址會變，需重新加入主畫面）。

## 檔案結構

```
index.html / styles.css / app.js   儀表板前端（無外部 CDN，圖表 SVG 自繪）
manifest.webmanifest / sw.js / icons/  PWA（加入主畫面；icon PNG 另附 icons/*.png.b64 文字版，
                                       初次推送只推 .b64，workflow 第一次執行時解碼還原 PNG 並 commit）
scripts/clinic.py                  抓取/解析/彙總/保留邏輯（純 Python 標準庫）
scripts/fetch.py                   CLI（--session/--departments/--dry-run/--analytics-only/--skip-analytics）
data/latest.json                   最新一輪 + 今日逐點 today_series
data/analytics.json                每日診次彙總、醫師排行、星期×時段熱力、每15分鐘未看診與推進速度（quarter_hourly，舊 hourly 保留相容）、未來七天預估
data/snapshots/YYYY-MM.jsonl       原始快照（依月分檔，保留365天）
data/sample-*.json                 範例資料（合成，前端範例模式才載入，預設關閉）
tests/                             解析/彙總/保留測試（合成 fixture，明標示）
.github/workflows/fetch.yml        每15分鐘抓取排程
.github/workflows/analytics.yml    時段結束後分析排程
fetch-workflow.yml / analytics-workflow.yml  根目錄副本，供手動建立 workflow 時複製貼上
```

每筆快照欄位：`captured_at`（Asia/Taipei）、`date`、`weekday`、`session`、`department`、`doctor`、`current_number`（數字或 null）、`status`（看診中/已停診等）、`waiting`、`source_time`（來源資料時間）。

每日診次彙總（`daily_sessions`）：首次/最後出現、最大目前號、最大未看診、估計總量峰值、最後未看診、看診速度、預估結束時間。未來七天預估依同星期同時段歷史中位數，樣本 <2 天標 `insufficient`，前端樣本 <3 天顯示「資料累積中」不給數字。

## 部署步驟（布布要做的）

1. 在 GitHub 建一個新的 **public** repo，建議名稱 `westgarden-clinic-dashboard`（勾 Add a README 也可以，之後會被本套件 README 取代）。
2. 把本套件檔案上傳到 repo 根目錄（網頁 Upload files 或請一二寶推；注意 `.github/workflows/` 兩個檔 Muse 的 GitHub App 沒有 workflows 權限推不上去，見下一步；icon 的 PNG 是 binary，推送時只推 `icons/*.png.b64` 文字版，PNG 本體不用推，workflow 第一次執行會自動解碼還原並 commit 回 repo，在那之前 Pages 上的 icon 會暫時缺圖，屬正常）。
3. 手動建立兩個 workflow：repo → Actions → New workflow → set up a workflow yourself，檔名分別改成 `.github/workflows/fetch.yml` 與 `.github/workflows/analytics.yml`，內容複製套件根目錄的 `fetch-workflow.yml`、`analytics-workflow.yml`，各自 Commit。
4. Settings → Actions → General → Workflow permissions 選 **Read and write permissions**，Save。
5. Settings → Pages → Source 選 **Deploy from a branch**，Branch 選 `main`、資料夾 `/ (root)`，Save。網址會是 `https://0xbupropion.github.io/westgarden-clinic-dashboard/`。
6. 在門診時間到 Actions →「抓取看診進度」→ Run workflow 手動跑一次，確認綠勾且 repo 出現 `data: 看診進度 …` commit；再開 Pages 網址確認數字與原網站對得上。**這一步同時驗證 Actions 機房 IP 沒被來源擋**；若失敗且 log 顯示疑似 CAPTCHA/挑戰（結束碼 2），不要繞過，找一二寶改替代執行環境。
7. iPhone Safari 開 Pages 網址 → 分享 → 加入主畫面。之後每天自動更新，不用再動它。

公開 repo 注意：快照與分析都是公開的（內容本來就是醫院公開查詢頁的醫師姓名與號碼，無病人個資）；若不想公開，改私有 repo 需 GitHub Pro 才能用 Pages，且 Actions 分鐘有額度上限。

## 本機執行與測試

```bash
python3 scripts/fetch.py --dry-run                    # 依台北時間抓目前時段，只印摘要不寫檔
python3 scripts/fetch.py --session evening            # 指定時段抓取並寫入 data/
python3 scripts/fetch.py --analytics-only             # 只重建 analytics.json
python3 -m unittest discover -s tests                 # 測試
python3 -m http.server 8000                           # 本機開 http://localhost:8000 看儀表板
```

抓取禮貌原則：循序、間隔 ≥1 秒、合理 User-Agent、只抓公開資料；不要改成平行轟炸或縮短間隔。
