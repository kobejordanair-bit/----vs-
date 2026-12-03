# 校準評級（deepAnalysis）批次補資料

替還沒有「校準評級」的人物，用 Claude API 照網站原本的校準 PROMPT 寫草稿。**這裡只產生草稿與檢查報告，不寫進網站。**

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

## 上線（不在這次授權內）

草稿經秉宸審過後另開一步：用正式站唯讀副本乾跑、備份、以版本比較（CAS）只新增 `deepAnalysis` 欄位、讀回比對雜湊，格式比照 `analysis-batch-50` 的 import 回執。已有校準評級的人一律不動；評級變動要秉宸在網站上自己按套用。
