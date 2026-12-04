# 校準評級（deepAnalysis）批次補資料

替還沒有「校準評級」的人物，用 Claude API 照網站原本的校準 PROMPT 寫草稿、檢查，再用 `publish.mjs` 寫進正式站（只新增缺的 `deepAnalysis`）。2026-12-04 的 574 篇已上線（`runs/publish-1/`）。

- 原 PROMPT：`backend/index.html` 的 `_loadCalibrationContent`，程式逐字取出、比對 SHA-256，一字不改。
- 另加一段固定的系統說明 `system-prompt.v1.md`：可以上網查證、異說要寫明、「」引文要逐字正確、正文不放網址、篇幅比照網站現有文章。
- 作者與來源規則：`author-policy.v3.json`（延續 `analysis-batch-50/author-policy.v2.json`）。

## 金鑰

1. 在 platform.claude.com 的 Console 開工作區 `dynasty-batch`，每月上限先設 40 美元，在這個工作區建金鑰。
2. PowerShell：`notepad analysis-deep-batch\.env`，貼上一行 `ANTHROPIC_API_KEY=你的金鑰`，存檔。
3. 不要設成全域環境變數，也不要貼到聊天或指令列。`.env` 已被 `.gitignore` 排除；程式只從這個檔讀，不會印出來。

## 指令（在 repo 根目錄）

```
node analysis-deep-batch/inventory.mjs [--live <userdata.json>]       # 數誰缺校準評級 → inventory.v1.json
node analysis-deep-batch/run.mjs render --label L --people 甲,乙        # 只產生 prompt，不花錢
node analysis-deep-batch/run.mjs trial  --label L --people 甲,乙 --yes  # 一般 API 試跑（花錢）
node analysis-deep-batch/run.mjs batch  --label L --all-missing --live <userdata.json> --yes   # Batch API（花錢，五折）
node analysis-deep-batch/run.mjs batch  --label L --probe --people 甲 --yes                     # 1–2 人的 Batch 探測（用公開目錄）
node analysis-deep-batch/run.mjs status  --label L
node analysis-deep-batch/run.mjs wait    --label L --yes                # 背景跑：每分鐘查一次，結束就取回、接續 pause_turn、跑檢查
node analysis-deep-batch/run.mjs collect --label L [--yes]              # 取回結果、跑檢查；--yes 才會用一般 API 接續停在 pause_turn 的人
node analysis-deep-batch/run.mjs check   --label L                      # 重跑檢查、重寫 REVIEW.md
node analysis-deep-batch/run.mjs fix     --label L                      # 套用 runs/L/fixes.json 的交審前修改（不花錢，逐筆記錄）
node analysis-deep-batch/run.mjs estimate --label L                     # 用試跑的實際用量估全量（不花錢）
node analysis-deep-batch/run.mjs ping                                   # 確認金鑰能用（不花錢）
cd analysis-deep-batch; npm.cmd test                                    # 檢查器的壞樣本測試
```

`--live` 可以給正式站 userdata 文件的唯讀副本，也可以給網站「全功能備份」下載的檔案（`format: dynasty-backup`）；兩種讀出的人一樣（`lib.test.mjs`）。放在 `private/`，不進 git。同一個 label 不能重跑，舊紀錄不會被蓋掉。系統提示：trial-1 用 v1；probe-1、half-1 用 v2（12/04 收緊篇幅、限定引文與學者人名要讀過才寫）；之後用 v3（再加一句簡評控制在四十五字內，因為 half-1 有 16／250 篇簡評超過五十字）。

金鑰放 `analysis-deep-batch/.env`（`ANTHROPIC_API_KEY=…` 或單獨一行金鑰都行；已被 `.gitignore` 擋住），程式不會把它印出來。

預設模型 `claude-opus-5-5`、effort `high`、每人最多網頁搜尋 5 次；可用 `--effort`、`--max-searches`、`--no-search`、`--model` 改。

## 檔案

| 位置 | 內容 | 進 git |
|---|---|---|
| `runs/<L>/manifest.json` | 每人的 prompt／請求雜湊、用量、花費、停止原因、搜尋紀錄（只有查詢字串與網址） | 是 |
| `runs/<L>/check.json`、`REVIEW.md` | 檢查結果；給秉宸審的整理稿 | 是 |
| `runs/<L>/manual.json` | 讀稿的人手寫的核對註記（`{"<人物 id>": ["…"]}`），`check` 會併進 REVIEW.md | 是 |
| `runs/<L>/fixes.json` | 交審前的修改（目前只准改簡評、判詞，不准改評級）；`fix` 套用後在 manifest 每人記下改前改後、誰改的、改前改後的檔案雜湊，API 原始回應仍在 private/ | 是 |
| `runs/<L>/estimate.json` | 用試跑實際用量換算的全量費用 | 是 |
| `drafts/<L>/<id>.deepAnalysis.md` | 草稿全文，就是將來要寫進 `deepAnalysis` 欄位的字 | 是 |
| `private/<L>/requests/`、`raw/` | 完整請求與 API 原始回應 | 否 |

## 檢查（`check.mjs`）

錯誤（草稿不能交審）：停止原因不是正常結束、缺四步驟或順序錯、缺【建議定案】或欄位（含網站解析器會把下一行吞掉的空欄位）、評級不在十三檔、簡評超過 50 字、判詞超過 20 字、提到別人的評級跟參考表不同、正文有網址或引用標記、簡體字、太短。

提醒（要人看）：建議改評級、「」引文在庫存古籍找不到、提到的人不在參考表、簡稱只對得上某個名字的尾巴（「世宗」可能是明世宗也可能是金世宗）、長度異常、沒有搜尋。同一人有將領、名臣兩筆（陸遜、陸遜(名臣)），或正式站有兩筆同名（閻錫山 B+ 與 A-），寫哪一筆的評級都算對。

「」也常拿來標術語（「開皇之治」），所以只有前面有「曰、云、稱、載、《書》」這類出處詞，或句中有逗號的，才當引文去比對古籍。`check.test.mjs` 有 14 個壞樣本，每個都必須被判失敗。

## 上線（`publish.mjs`）

`plan` 只新增 `modifiedLegends[id].deepAnalysis`：已有校準評級的人（含只有空白的算缺）一律不動，評級、稱號、標籤也不動。`plan-ranks` 另外把建議的評級照網站「套用」只勾評級的做法寫進去（見下面「評級變動」）。寫入走已登入的 wrangler，直接改 D1，不經網站 API、不需要網站密碼。

```
# 在 cloudflare/ 底下，正式站唯讀拉一份（同時是備份），放 private/
wrangler d1 execute dynasty-data --remote --json --command "SELECT id, revision, version, chunks, updated_at FROM workspace_documents WHERE id='userdata'" > meta-before.json
wrangler d1 execute dynasty-data --remote --json --command "SELECT chunk_index, content FROM workspace_chunks WHERE document_id='userdata' AND version=(SELECT version FROM workspace_documents WHERE id='userdata') ORDER BY chunk_index" > chunks-before.json

# 在 repo 根目錄：乾跑，產生 private/<N>/publish.sql 與 runs/<N>/dry-run.json
node analysis-deep-batch/publish.mjs plan --name N --labels probe-1,half-1,half-2 --before-meta … --before-chunks … --owner-decision "…"

# 本機演練（cloudflare/ 底下，--local --persist-to 暫存資料夾）：0001_storage.sql → seed-local.sql → publish-local.sql，讀回後
node analysis-deep-batch/publish.mjs verify --name N --after-meta … --after-chunks … --local

# 正式寫入（cloudflare/ 底下），讀回後 verify（不加 --local）寫 runs/<N>/apply.json
wrangler d1 execute dynasty-data --remote --file <絕對路徑>/private/N/publish.sql --yes
```

- `plan` 只收檢查全過、檔案雜湊與 manifest 相符的草稿；拒絕重複、不在人物庫、會蓋掉既有校準評級、空白的草稿；用網站自己的 `validateUserPatch`／`userSnapshot` 驗過，確認目標以外整份文件逐位元相同。
- `publish.sql` 的順序：保護條件①（文件仍是乾跑時的 version／revision／分塊數，否則整份停下）→ 寫新分塊（新 version，網站還看不到）→ 以舊 version 為條件切換（CAS）→ 保護條件②（新 version 與分塊數都到位）→ 刪舊分塊 → 收掉保護表。中途任何一步失敗，網站都還是讀得到完整的舊文件或新文件。
- 已開著的網頁存檔時會帶舊 revision，網站回 409、不會蓋掉；請重新載入雲端資料再編修。
- `verify` 讀回後比對 version、revision、整份文件與乾跑計畫相同、雜湊、574 篇都在；不過就 exit 1。

| 位置 | 內容 | 進 git |
|---|---|---|
| `runs/<N>/dry-run.json` | 前後 version／revision／雜湊、每人 id 與草稿雜湊、未套用的評級變動數、未核對引文數、秉宸的決定 | 是 |
| `runs/<N>/local-rehearsal.json`、`apply.json` | 本機演練（含重跑被保護條件擋下的壞樣本）與正式寫入的讀回比對 | 是 |
| `private/publish/`、`private/<N>/` | 寫入前的正式站備份、計畫後的整份文件、SQL、讀回 | 否 |

publish-1（2026-12-04）：r105 → r106，574 篇，讀回與計畫逐位元相同。寫入前的整份正式資料備份在 `private/publish/chunks-before.json`、`meta-before.json`（只在本機）。

### 評級變動（`plan-ranks`）

```
node analysis-deep-batch/publish.mjs plan-ranks --name N --labels probe-1,half-1,half-2 --before-meta … --before-chunks … [--skip 甲,乙] --owner-decision "…"
```

本機演練、正式寫入、`verify` 都跟上面一樣。

- **照網站「套用」只勾評級的寫法**（`backend/index.html` 的 `applyDeepSuggestions`）：
  - 自訂人物改 `customLegends[i].rank`；
  - 內建人物改 `modifiedLegends[id].rank`；
  - 稱號、標籤、簡評、判詞都不動。
- **只收檢查全過的草稿**。每個人都要通過三項比對：
  - 草稿的「原評級」等於網站現在顯示的評級（`modifiedLegends` 蓋過原資料的那套合併）。對不上就停，代表草稿寫好後評級被改過。
  - 已上線那篇用網站自己的 `【建議定案】` 解析，讀出來的建議等於要套的評級。
  - 自訂人物若在 `modifiedLegends` 也有評級，就拒絕，因為套用了畫面也不會變。
- **整份文件的檢查**：
  - 除了目標的評級以外，整份文件逐位元相同；
  - 用網站自己的驗證規則驗過；
  - 每個目標套完後顯示的就是新評級。
- `verify` 比對整份文件與計畫相同，並逐一確認每人顯示的評級等於計畫。

**ranks-1（2026-12-05）**
- **結果**：r106 → r107，套用 69 人（升 14、降 55）。其中 54 人是自訂人物、15 人是內建人物。
- **驗證**：讀回與計畫逐位元相同；網站上顯示的也是新評級。
- **跳過兩人**：李安全、李遵頊兩篇都建議 D → C-，但各自都以對方留在 D 為前提，互相矛盾。
  - 秉宸 2026-12-05 決定「都維持 D」，所以正式站不用再改。
  - 兩篇校準評級的正文照舊留著，只是不套用。
- **備份**：寫入前的正式資料在 `private/ranks-1/chunks-before.json`、`meta-before.json`（只在本機）。
