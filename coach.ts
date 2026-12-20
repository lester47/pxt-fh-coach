/**
 * ==============================================================
 * pxt-fh-coach：匹克球揮拍智慧教練（手腕發送端）擴充 v1.5
 * ==============================================================
 *
 * 用法：在 CreateAI 訓練好模型 →「在 MakeCode 中編輯」→ 擴充 → 貼上本 repo 網址
 *       → 刪除 CreateAI 預設的「當 ML ... 開始」積木 → 下載。不需要寫任何程式。
 *
 * 模型類別依「標籤開頭數字」自動對應（不依事件 ID、順序或中文名稱）：
 *   0 預備動作  1 正確  2 動作太小  3 方向錯誤  4 手腕亂甩  5 收拍不完整  6 其他
 * 例：「0預備動作」「1.正手正確」「2太小」都可以。1～5 必須各剛好一類；
 * 0、6 可省略（建議保留），有的話也不能重複。
 *
 * 操作：A 開始整段練習、A+B 隨時結束。
 * 每一輪：3、2、1 各 1000ms →「1」一熄滅立刻監聽（與 CreateAI 錄樣本的倒數相同）
 *        → 監聽（預設＝模型錄音長度＋1000ms）→ 判定一次、廣播一次
 *        → 冷卻 1200ms（顯示結果）→ 自動進入下一輪 3、2、1。
 * 判定（v1.4）：擴充自己也讀加速度，找出這一輪的揮拍起訖；只採計「推論窗包含整個揮拍」
 *        （揮拍能量 ≥ 85% 落在窗內）的推論投票，和訓練樣本「整個揮拍在錄音窗內」的條件一致。
 * 動作：用「設定動作」積木選擇（預設正手抽球）。廣播 = 動作編號×10 + 結果：
 *   1 正手抽球 FH(11～16)  2 反手抽球 BH(21～26)  3 下手發球 SV(31～36)
 *   4 正手丁克 FD(41～46)  5 反手丁克 BD(51～56)
 * 通訊：Radio group 87，只送 x1～x6，不送 x0（READY）。
 * 診斷：手腕端 USB（115200）輸出 DIAG 行，與接收端正式事件無關。
 * 無線診斷（v1.5）：結果數字送出後，再用 buffer 封包把 BOOT／SWING／WIN／DECIDE／STOP
 *        的重點無線送給接收端 v1.1，接收端轉成 DIAG 行給網頁「診斷紀錄」面板。
 *        舊接收端 v1.0 沒有 buffer 處理，會直接忽略這些封包，結果代碼照常運作。
 *        每輪約 3～8 個封包、間隔 30ms，在冷卻期間送完；可用積木切換 關閉／摘要／完整。
 */

/**
 * 練習動作（與接收端、網頁的動作編號相同）
 */
enum CoachAction {
    //% block="正手抽球"
    ForehandDrive = 1,
    //% block="反手抽球"
    BackhandDrive = 2,
    //% block="下手發球"
    Serve = 3,
    //% block="正手丁克"
    ForehandDink = 4,
    //% block="反手丁克"
    BackhandDink = 5
}

/**
 * 無線診斷內容
 */
enum CoachRadioDiag {
    //% block="關閉"
    Off = 0,
    //% block="摘要（每輪 SWING＋DECIDE）"
    Summary = 1,
    //% block="完整（再加每次推論 WIN）"
    Full = 2
}

//% color=#16a34a icon="\uf0e7" block="匹克球教練"
namespace fhCoach {

    // ==========================================================
    // 一、集中參數（實際採用值；可用積木在「當開機時」修改）
    // ==========================================================

    const 版本 = "pxt-fh-coach v1.5"
    const 版本碼 = 15            // 無線診斷 BOOT 封包用
    let 動作編號 = 1            // 1 正手抽球（預設）～5 反手丁克，廣播 = 動作編號×10 + 結果
    let 無線電群組 = 87
    let 發射功率 = 7
    let 倒數每段時間 = 1000
    let 揮拍監聽時間 = 2000       // 讀到模型錄音長度後自動改成「窗長＋監聽延長」（除非用積木手動設定）
    let 監聽時間已手動設定 = false
    let 監聽延長時間 = 1000       // 窗長之後多聽的時間，讓揮拍結束後還有推論能看到整個揮拍
    const 監聽時間下限 = 500
    const 監聽時間上限 = 10000
    let 冷卻時間 = 1200          // 回報後顯示結果並休息，之後自動下一輪
    let 結果信心門檻 = 80
    let 最少揮拍證據次數 = 1      // 採計窗內的票數下限（只看完整窗，所以 1 票即可）
    let 揮拍門檻 = 250            // mg：加速度大小偏離 1g 的峰值低於此值 → 視為沒有揮拍
    const 動作底噪 = 150          // mg：低於此值不算動作（不計能量、用來切出揮拍段）
    const 揮拍間隙上限 = 300      // ms：揮拍段中允許的靜止空檔，超過就算另一段動作
    let 完整窗門檻 = 85           // %：推論窗內含揮拍能量的比例 ≥ 此值才採計
    const 等待切片 = 20
    let 啟用診斷輸出 = true
    let 無線診斷等級 = 2          // 0 關閉、1 摘要、2 完整（預設）

    // ==========================================================
    // 二、角色（依標籤開頭數字）
    // ==========================================================

    const 角色_未知 = -1
    const 角色_預備 = 0
    const 角色_正確 = 1
    // 2～5：錯誤 1～4
    const 角色_收拍 = 5
    const 角色_其他 = 6

    // 事件值（eventValue）→ 角色；索引 0..31
    let 事件角色: number[] = []
    // 角色 → MlEvent
    let 角色事件: MlEvent[] = []
    let 已初始化 = false
    let 模型可用 = false
    let 模型窗長 = 0

    // ==========================================================
    // 三、狀態
    // ==========================================================

    const 狀態_停止 = 0
    const 狀態_準備下一輪 = 1   // 已開始練習，等主循環開始下一輪倒數
    const 狀態_冷卻 = 2
    const 狀態_倒數 = 3
    const 狀態_監聽 = 4
    const 狀態_結算 = 5
    const 狀態_顯示結果 = 6
    const 狀態_模型錯誤 = 9

    let 狀態 = 狀態_停止
    let 工作階段 = 0
    let 回合編號 = 0
    let 狀態進入時間 = 0

    let 監聽開始時間 = 0
    // 索引 0～6 為角色；7 = Unknown；8 = 信心不足
    let 證據分數: number[] = [0, 0, 0, 0, 0, 0, 0, 0, 0]
    let 證據次數: number[] = [0, 0, 0, 0, 0, 0, 0, 0, 0]
    let 證據信心總和: number[] = [0, 0, 0, 0, 0, 0, 0, 0, 0]
    const 格_UNKNOWN = 7
    const 格_信心不足 = 8
    let 監聽推論總數 = 0

    // 加速度紀錄（倒數＋監聽期間，每 20ms 一筆）：時間、偏離 1g 的量（mg）
    const 紀錄容量 = 300
    let 樣本時間: number[] = []
    let 樣本偏離: number[] = []
    let 樣本寫入 = 0          // 下一筆寫入位置（環狀）
    let 樣本筆數 = 0
    // 監聽期間的推論紀錄
    const 推論容量 = 64
    let 推論時間: number[] = []
    let 推論角色: number[] = []
    let 推論信心: number[] = []
    let 推論筆數 = 0

    // ==========================================================
    // 四、診斷
    // ==========================================================

    function 診斷(文字: string) {
        if (啟用診斷輸出) {
            serial.writeLine("DIAG," + input.runningTime() + "," + 文字)
        }
    }

    // ---- 無線診斷（buffer 封包，每包最多 19 位元組）----
    // 0xD1 BOOT/START、0xD2 SWING、0xD3 WIN（每包最多 3 筆）、0xD4 DECIDE、0xD5 STOP
    const 無線佇列上限 = 24
    const 無線間隔 = 30
    let 無線佇列: Buffer[] = []
    const 原因名稱 = ["ok", "ok_partial", "no_inference", "no_swing", "no_full_window",
        "no_swing_evidence", "too_few_hits", "tie", "other_dominates"]

    function 夾(v: number, 下: number, 上: number): number {
        return Math.max(下, Math.min(上, v))
    }

    function 排入無線(b: Buffer) {
        if (無線佇列.length < 無線佇列上限) 無線佇列.push(b)
    }

    function 無線開機封包() {
        if (無線診斷等級 <= 0) return
        const b = pins.createBuffer(19)
        b[0] = 0xD1
        b[1] = 版本碼
        b[2] = 動作編號
        b[3] = 工作階段 & 0xFF
        b[4] = !已初始化 ? 0 : (模型可用 ? 1 : 2)
        b.setNumber(NumberFormat.UInt16LE, 5, 夾(模型窗長, 0, 65535))
        b.setNumber(NumberFormat.UInt16LE, 7, 夾(揮拍監聽時間, 0, 65535))
        b.setNumber(NumberFormat.UInt16LE, 9, 夾(監聽延長時間, 0, 65535))
        b.setNumber(NumberFormat.UInt16LE, 11, 夾(揮拍門檻, 0, 65535))
        b[13] = 夾(完整窗門檻, 0, 255)
        b[14] = 夾(結果信心門檻, 0, 255)
        b.setNumber(NumberFormat.UInt16LE, 15, 夾(冷卻時間, 0, 65535))
        b[17] = 夾(無線電群組, 0, 255)
        b[18] = 無線診斷等級
        排入無線(b)
    }

    function 無線停止封包() {
        if (無線診斷等級 <= 0) return
        const b = pins.createBuffer(4)
        b[0] = 0xD5
        b.setNumber(NumberFormat.UInt16LE, 1, 回合編號 & 0xFFFF)
        b[3] = 工作階段 & 0xFF
        排入無線(b)
    }

    // 判定時先暫存，結果數字送出後才排入佇列（結果永遠先送）
    let 待送揮拍: Buffer = null
    let 待送判定: Buffer = null
    let 待送推論: Buffer[] = []
    let 推論包: Buffer = null
    let 推論包筆數 = 0

    function 暫存揮拍(有揮拍: boolean, 窗長: number) {
        const b = pins.createBuffer(14)
        b[0] = 0xD2
        b.setNumber(NumberFormat.UInt16LE, 1, 回合編號 & 0xFFFF)
        b[3] = 有揮拍 ? 1 : 0
        b.setNumber(NumberFormat.Int16LE, 4, 夾(揮拍開始 - 監聽開始時間, -32768, 32767))
        b.setNumber(NumberFormat.Int16LE, 6, 夾(揮拍結束 - 監聽開始時間, -32768, 32767))
        b.setNumber(NumberFormat.UInt16LE, 8, 夾(揮拍峰值, 0, 65535))
        b.setNumber(NumberFormat.UInt16LE, 10, 夾(窗長, 0, 65535))
        b.setNumber(NumberFormat.UInt16LE, 12, 夾(揮拍門檻, 0, 65535))
        待送揮拍 = b
    }

    function 暫存推論(序: number, 相對時間: number, 角色: number, 信心: number, 涵蓋: number, 採計: boolean) {
        if (無線診斷等級 < 2) return
        if (!推論包 || 推論包筆數 >= 3) {
            推論包 = pins.createBuffer(4 + 15)
            推論包[0] = 0xD3
            推論包.setNumber(NumberFormat.UInt16LE, 1, 回合編號 & 0xFFFF)
            推論包[3] = 序 & 0xFF
            推論包筆數 = 0
            待送推論.push(推論包)
        }
        const o = 4 + 推論包筆數 * 5
        推論包.setNumber(NumberFormat.Int16LE, o, 夾(相對時間, -32768, 32767))
        推論包.setNumber(NumberFormat.Int8LE, o + 2, 夾(角色, -128, 127))
        推論包.setNumber(NumberFormat.Int8LE, o + 3, 夾(信心, -128, 127))
        推論包[o + 4] = 夾(涵蓋, 0, 127) | (採計 ? 0x80 : 0)
        推論包筆數 += 1
    }

    function 暫存判定(最佳: number, 次佳: number, 採計數: number, 最佳涵蓋: number, 原因: string, 結果: number) {
        const b = pins.createBuffer(19)
        b[0] = 0xD4
        b.setNumber(NumberFormat.UInt16LE, 1, 回合編號 & 0xFFFF)
        b[3] = 夾(動作編號 * 10 + 結果, 0, 255)
        b[4] = Math.max(0, 原因名稱.indexOf(原因))
        b.setNumber(NumberFormat.Int8LE, 5, 最佳)
        b.setNumber(NumberFormat.UInt16LE, 6, 最佳 >= 0 ? 夾(證據分數[最佳], 0, 65535) : 0)
        b.setNumber(NumberFormat.Int8LE, 8, 次佳)
        b.setNumber(NumberFormat.UInt16LE, 9, 次佳 >= 0 ? 夾(證據分數[次佳], 0, 65535) : 0)
        b.setNumber(NumberFormat.UInt16LE, 11, 夾(證據分數[角色_其他], 0, 65535))
        b[13] = 夾(證據次數[角色_預備], 0, 255)
        b[14] = 夾(證據次數[格_UNKNOWN], 0, 255)
        b[15] = 夾(證據次數[格_信心不足], 0, 255)
        b[16] = 夾(採計數, 0, 255)
        b[17] = 夾(監聽推論總數, 0, 255)
        b[18] = 夾(最佳涵蓋, 0, 255)
        待送判定 = b
    }

    function 清除待送() {
        待送揮拍 = null
        待送判定 = null
        待送推論 = []
        推論包 = null
        推論包筆數 = 0
    }

    // 結果數字送出之後呼叫：依序排入 DECIDE、SWING、WIN
    function 送出本輪無線診斷() {
        if (無線診斷等級 > 0) {
            if (待送判定) 排入無線(待送判定)
            if (待送揮拍) 排入無線(待送揮拍)
            if (無線診斷等級 >= 2 && 待送推論.length > 0) {
                // 最後一包可能不滿 3 筆：裁掉沒用到的位元組（Buffer.slice 的第二個參數是長度）
                if (推論包 && 推論包筆數 < 3) 待送推論[待送推論.length - 1] = 推論包.slice(0, 4 + 推論包筆數 * 5)
                for (const b of 待送推論) 排入無線(b)
            }
        }
        清除待送()
    }

    // ==========================================================
    // 五、模型對應（延遲到 CreateAI 的 autogenerated.ts 執行之後）
    // ==========================================================

    function 標籤數字(標籤: string): number {
        if (!標籤) return -1
        // 略過開頭空白；接受半形 0～9 與全形 ０～９
        let i = 0
        while (i < 標籤.length && 標籤.charCodeAt(i) == 32) i++
        if (i >= 標籤.length) return -1
        const c = 標籤.charCodeAt(i)
        if (c >= 48 && c <= 57) return c - 48
        if (c >= 65296 && c <= 65305) return c - 65296
        return -1
    }

    function 確保初始化(): boolean {
        if (已初始化) return 模型可用
        if (!ml.events || ml.events.length <= 1) return false   // 模型尚未載入
        已初始化 = true
        for (let i = 0; i < 32; i++) 事件角色[i] = 角色_未知
        for (let r = 0; r <= 6; r++) 角色事件[r] = null
        let 錯誤 = ""
        for (const ev of ml.events) {
            if (ev.eventValue <= 1) continue    // Unknown
            const n = 標籤數字(ev.eventLabel)
            診斷("MODEL_CLASS,id=" + ev.eventValue + ",label=" + ev.eventLabel + ",role=" + n)
            if (n < 0 || n > 6) {
                錯誤 += "bad_label:" + ev.eventLabel + ";"
                continue
            }
            if (角色事件[n]) {
                錯誤 += "dup_role:" + n + ";"
                continue
            }
            角色事件[n] = ev
            if (ev.eventValue < 32) 事件角色[ev.eventValue] = n
        }
        for (let r = 角色_正確; r <= 角色_收拍; r++) {
            if (!角色事件[r]) 錯誤 += "missing_role:" + r + ";"
        }
        if (!角色事件[角色_預備]) 診斷("WARN_NO_READY_CLASS")
        if (!角色事件[角色_其他]) 診斷("WARN_NO_OTHER_CLASS")
        模型窗長 = 讀取窗長()
        診斷("MODEL_WINDOW_MS," + 模型窗長)
        if (!監聽時間已手動設定 && 模型窗長 >= 監聽時間下限 && 模型窗長 <= 監聽時間上限) {
            揮拍監聽時間 = Math.min(監聽時間上限, 模型窗長 + 監聽延長時間)
            診斷("LISTEN_FROM_MODEL," + 揮拍監聽時間 + ",window=" + 模型窗長 + ",extra=" + 監聽延長時間)
        } else if (模型窗長 > 0 && 揮拍監聽時間 < 模型窗長) {
            診斷("WARN_LISTEN_LT_WINDOW,window=" + 模型窗長 + ",listen=" + 揮拍監聽時間)
        }
        if (錯誤.length > 0) {
            模型可用 = false
            診斷("MODEL_ERROR," + 錯誤)
            狀態 = 狀態_模型錯誤
            顯示模型錯誤()
            return false
        }
        模型可用 = true
        ml.isDetected(ml.event.Unknown)   // 啟動背景推論
        診斷("MODEL_OK")
        return true
    }

    function 讀取窗長(): number {
        if (typeof ml.getModelBlob !== "function") return 0
        const b = ml.getModelBlob()
        // 模型標頭：magic(u32) header_size(u16) samples_period(u16) samples_length(u16)
        if (!b || b.length < 10) return 0
        const 週期 = b.getNumber(NumberFormat.UInt16LE, 6)
        const 筆數 = b.getNumber(NumberFormat.UInt16LE, 8)
        return 週期 * 筆數
    }

    function 取得角色(事件值: number): number {
        if (事件值 >= 0 && 事件值 < 32) return 事件角色[事件值]
        return 角色_未知
    }

    function 角色信心(角色: number): number {
        if (角色 < 0 || !角色事件[角色]) return -1   // Unknown 無信心值，不是 0%
        return ml.getCertainty(角色事件[角色])
    }

    function 清除本輪證據() {
        for (let i = 0; i < 9; i++) {
            證據分數[i] = 0
            證據次數[i] = 0
            證據信心總和[i] = 0
        }
        監聽推論總數 = 0
        推論筆數 = 0
    }

    function 清除加速度紀錄() {
        樣本寫入 = 0
        樣本筆數 = 0
    }

    function 記錄加速度() {
        const 偏離 = Math.abs(input.acceleration(Dimension.Strength) - 1000)
        樣本時間[樣本寫入] = input.runningTime()
        樣本偏離[樣本寫入] = 偏離
        樣本寫入 = (樣本寫入 + 1) % 紀錄容量
        if (樣本筆數 < 紀錄容量) 樣本筆數 += 1
    }

    function 有效窗長(): number {
        if (模型窗長 > 0) return 模型窗長
        return Math.max(監聽時間下限, 揮拍監聽時間 - 監聽延長時間)
    }

    function 處理推論(事件值: number) {
        if (!模型可用) return
        const 現在 = input.runningTime()
        const 角色 = 取得角色(事件值)
        const 信心 = 角色信心(角色)

        if (狀態 != 狀態_停止) {
            診斷("INF," + 回合編號 + "," + 狀態 + "," + 角色 + "," + 信心)
        }

        if (狀態 == 狀態_監聽) {
            if (現在 < 監聽開始時間) return
            監聽推論總數 += 1
            // 先記下來；監聽結束、知道揮拍起訖後才決定哪些推論採計
            if (推論筆數 < 推論容量) {
                推論時間[推論筆數] = 現在
                推論角色[推論筆數] = 角色
                推論信心[推論筆數] = 信心
                推論筆數 += 1
            }
        }
    }

    // ==========================================================
    // 六、整輪判定
    // ==========================================================

    function 比較(甲: number, 乙: number): number {
        if (乙 < 0) return 1
        if (證據分數[甲] != 證據分數[乙]) return 證據分數[甲] - 證據分數[乙]
        return 證據信心總和[甲] - 證據信心總和[乙]
    }

    function 能量(偏離: number): number {
        // 單位 0.01g 的平方，避免大數；低於底噪不計
        if (偏離 < 動作底噪) return 0
        const g = Math.idiv(偏離, 10)
        return g * g
    }

    // 找出這一輪的揮拍段：以偏離最大的樣本為中心，往兩側延伸，
    // 直到靜止（低於底噪）超過揮拍間隙上限。回傳 false 表示沒有揮拍。
    let 揮拍開始 = 0
    let 揮拍結束 = 0
    let 揮拍峰值 = 0
    let 揮拍總能量 = 0
    let 段時間: number[] = []
    let 段偏離: number[] = []
    function 找出揮拍(起點時間: number, 終點時間: number): boolean {
        揮拍峰值 = 0
        揮拍總能量 = 0
        let 峰值序 = -1
        const 最舊 = (樣本寫入 - 樣本筆數 + 紀錄容量) % 紀錄容量
        // 依時間順序取出區間內的樣本
        let 時間: number[] = []
        let 偏離: number[] = []
        for (let k = 0; k < 樣本筆數; k++) {
            const j = (最舊 + k) % 紀錄容量
            const t = 樣本時間[j]
            if (t < 起點時間 || t > 終點時間) continue
            時間.push(t)
            偏離.push(樣本偏離[j])
            if (樣本偏離[j] > 揮拍峰值) {
                揮拍峰值 = 樣本偏離[j]
                峰值序 = 偏離.length - 1
            }
        }
        if (峰值序 < 0 || 揮拍峰值 < 揮拍門檻) return false
        let 左 = 峰值序
        for (let k = 峰值序 - 1; k >= 0; k--) {
            if (時間[左] - 時間[k] > 揮拍間隙上限) break
            if (偏離[k] >= 動作底噪) 左 = k
        }
        let 右 = 峰值序
        for (let k = 峰值序 + 1; k < 時間.length; k++) {
            if (時間[k] - 時間[右] > 揮拍間隙上限) break
            if (偏離[k] >= 動作底噪) 右 = k
        }
        揮拍開始 = 時間[左]
        揮拍結束 = 時間[右]
        for (let k = 左; k <= 右; k++) 揮拍總能量 += 能量(偏離[k])
        if (揮拍總能量 <= 0) return false
        // 暫存揮拍段樣本，供計算各推論窗的涵蓋率
        段時間 = 時間.slice(左, 右 + 1)
        段偏離 = 偏離.slice(左, 右 + 1)
        return true
    }

    // 推論窗 (結束時間 − 窗長, 結束時間] 內含的揮拍能量百分比
    function 涵蓋率(結束時間: number, 窗長: number): number {
        let 內 = 0
        const 開始時間 = 結束時間 - 窗長
        for (let k = 0; k < 段時間.length; k++) {
            if (段時間[k] > 開始時間 && 段時間[k] <= 結束時間) 內 += 能量(段偏離[k])
        }
        return Math.floor(內 * 100 / 揮拍總能量)
    }

    function 判定本輪(): number {
        const 窗長 = 有效窗長()
        const 有揮拍 = 找出揮拍(監聽開始時間 - 窗長, 監聽開始時間 + 揮拍監聽時間)
        let 採計數 = 0
        let 最佳涵蓋 = 0
        let 涵蓋: number[] = []
        清除待送()
        暫存揮拍(有揮拍, 窗長)
        if (有揮拍) {
            診斷("SWING," + 回合編號 + ",start=" + (揮拍開始 - 監聽開始時間) +
                ",end=" + (揮拍結束 - 監聽開始時間) + ",dur=" + (揮拍結束 - 揮拍開始) +
                ",peak=" + 揮拍峰值 + ",window=" + 窗長)
            for (let i = 0; i < 推論筆數; i++) {
                涵蓋[i] = 涵蓋率(推論時間[i], 窗長)
                if (涵蓋[i] > 最佳涵蓋) 最佳涵蓋 = 涵蓋[i]
            }
            // 沒有任何窗達到完整門檻（揮拍比窗長還長，或揮拍太晚）→ 退而採計涵蓋最多的窗
            const 採計門檻 = 最佳涵蓋 >= 完整窗門檻 ? 完整窗門檻 : Math.max(1, 最佳涵蓋 - 5)
            for (let i = 0; i < 推論筆數; i++) {
                const 採計 = 涵蓋[i] >= 採計門檻
                const 角色 = 推論角色[i]
                const 信心 = 推論信心[i]
                診斷("WIN," + 回合編號 + "," + (推論時間[i] - 監聽開始時間) + "," + 角色 + "," +
                    信心 + ",cov=" + 涵蓋[i] + (採計 ? ",use" : ",skip"))
                暫存推論(i, 推論時間[i] - 監聽開始時間, 角色, 信心, 涵蓋[i], 採計)
                if (!採計) continue
                採計數 += 1
                if (角色 == 角色_未知) {
                    證據次數[格_UNKNOWN] += 1
                } else if (信心 >= 結果信心門檻) {
                    證據次數[角色] += 1
                    證據分數[角色] += 涵蓋[i]     // 越完整的窗票越重，減少平手
                    證據信心總和[角色] += 信心
                } else {
                    證據次數[格_信心不足] += 1
                }
            }
        } else {
            診斷("SWING," + 回合編號 + ",none,peak=" + 揮拍峰值 + ",threshold=" + 揮拍門檻)
        }

        let 最佳 = -1
        let 次佳 = -1
        for (let r = 角色_正確; r <= 角色_收拍; r++) {
            if (最佳 < 0 || 比較(r, 最佳) > 0) {
                次佳 = 最佳
                最佳 = r
            } else if (次佳 < 0 || 比較(r, 次佳) > 0) {
                次佳 = r
            }
        }
        let 原因 = ""
        let 結果 = 6
        if (監聽推論總數 == 0) 原因 = "no_inference"
        else if (!有揮拍) 原因 = "no_swing"
        else if (採計數 == 0) 原因 = "no_full_window"
        else if (證據分數[最佳] == 0) 原因 = "no_swing_evidence"
        else if (證據次數[最佳] < 最少揮拍證據次數) 原因 = "too_few_hits"
        else if (比較(最佳, 次佳) == 0) 原因 = "tie"
        else if (角色事件[角色_其他] && 證據分數[角色_其他] > 證據分數[最佳]) 原因 = "other_dominates"
        else {
            原因 = (最佳涵蓋 >= 完整窗門檻) ? "ok" : "ok_partial"
            結果 = 最佳      // 角色 1～5 = 結果 1～5
        }
        診斷("DECIDE," + 回合編號 + ",best=" + 最佳 + ",score=" + 證據分數[最佳] +
            ",second=" + 次佳 + ",score2=" + 證據分數[次佳] +
            ",other=" + 證據分數[角色_其他] + ",ready=" + 證據次數[角色_預備] +
            ",unknown=" + 證據次數[格_UNKNOWN] + ",low=" + 證據次數[格_信心不足] +
            ",used=" + 採計數 + ",n=" + 監聽推論總數 + ",bestcov=" + 最佳涵蓋 +
            ",reason=" + 原因 + ",result=" + 結果)
        暫存判定(最佳, 次佳, 採計數, 最佳涵蓋, 原因, 結果)
        return 結果
    }

    // ==========================================================
    // 七、LED
    // ==========================================================

    function 顯示狀態圖示() {
        if (狀態 == 狀態_停止) basic.showIcon(IconNames.Asleep, 0)
    }

    function 顯示模型錯誤() {
        // 左右兩條直線＋中間點：模型標籤不符合 0～6
        basic.showLeds(`
            # . . . #
            # . . . #
            # . # . #
            # . . . #
            # . . . #
        `, 0)
    }

    function 畫倒數(排數: number) {
        basic.clearScreen()
        for (let y = 0; y < 排數; y++) {
            for (let x = 0; x < 5; x++) led.plot(x, y)
        }
    }

    function 顯示結果(結果: number) {
        if (結果 == 1) {
            basic.showIcon(IconNames.Yes, 0)
        } else if (結果 >= 2 && 結果 <= 5) {
            basic.clearScreen()
            for (let x = 0; x < 5; x++) led.plot(x, 結果 - 2)
        } else {
            basic.showLeds(`
                . # # # .
                . . . # .
                . . # # .
                . . . . .
                . . # . .
            `, 0)
        }
    }

    // ==========================================================
    // 八、狀態切換與一輪流程
    // ==========================================================

    function 進入狀態(新狀態: number) {
        狀態 = 新狀態
        狀態進入時間 = input.runningTime()
        顯示狀態圖示()
    }

    function 階段有效(階段: number): boolean {
        return 工作階段 == 階段 && 狀態 != 狀態_停止 && 狀態 != 狀態_模型錯誤
    }

    function 可中斷等待(毫秒: number, 階段: number): boolean {
        const 開始 = input.runningTime()
        while (input.runningTime() - 開始 < 毫秒) {
            if (!階段有效(階段)) return false
            basic.pause(等待切片)
        }
        return 階段有效(階段)
    }

    function 執行一輪(階段: number) {
        進入狀態(狀態_倒數)
        回合編號 += 1
        清除本輪證據()
        清除加速度紀錄()
        診斷("COUNTDOWN_START," + 回合編號)
        for (let 排數 = 3; 排數 >= 1; 排數--) {
            if (!階段有效(階段)) return
            畫倒數(排數)
            if (!可中斷等待(倒數每段時間, 階段)) {
                診斷("COUNTDOWN_CANCEL," + 回合編號)
                return
            }
        }
        if (!階段有效(階段)) return
        basic.clearScreen()

        清除本輪證據()
        監聽開始時間 = input.runningTime()
        狀態 = 狀態_監聽
        狀態進入時間 = 監聽開始時間
        診斷("LISTEN_START," + 回合編號)
        if (!可中斷等待(揮拍監聽時間, 階段)) {
            診斷("LISTEN_CANCEL," + 回合編號)
            return
        }

        狀態 = 狀態_結算
        診斷("LISTEN_END," + 回合編號)
        const 結果 = 判定本輪()
        if (!階段有效(階段)) return
        狀態 = 狀態_顯示結果
        狀態進入時間 = input.runningTime()
        const 代碼 = 動作編號 * 10 + 結果
        radio.sendNumber(代碼)
        診斷("SEND," + 回合編號 + "," + 代碼)
        送出本輪無線診斷()
        顯示結果(結果)

        狀態 = 狀態_冷卻
        狀態進入時間 = input.runningTime()
        if (!可中斷等待(冷卻時間, 階段)) return
        清除本輪證據()
        狀態 = 狀態_準備下一輪
        狀態進入時間 = input.runningTime()
    }

    // ==========================================================
    // 九、可在「當開機時」調整的參數積木
    // ==========================================================

    /**
     * 設定要練習的動作（決定廣播代碼十位數；模型標籤規則不變）
     */
    //% block="匹克球教練 設定動作 $action"
    //% action.defl=CoachAction.ForehandDrive
    //% weight=100
    export function setAction(action: CoachAction) {
        if (action >= 1 && action <= 5) 動作編號 = action
        診斷("ACTION," + 動作編號)
    }

    /**
     * 目前設定的動作編號（1～5）
     */
    //% block="匹克球教練 目前動作編號"
    export function actionNumber(): number {
        return 動作編號
    }

    /**
     * 設定無線電群組（預設 87，接收端必須相同）
     */
    //% block="匹克球教練 設定無線電群組 $group"
    //% group.min=0 group.max=255 group.defl=87
    export function setRadioGroup(group: number) {
        無線電群組 = group
        radio.setGroup(無線電群組)
    }

    /**
     * 設定結果信心門檻（%），低於此值的判斷不採計
     */
    //% block="匹克球教練 設定結果信心門檻 $result"
    //% result.min=0 result.max=100 result.defl=80
    export function setResultThreshold(result: number) {
        結果信心門檻 = result
    }

    /**
     * 手動設定每輪監聽時間（毫秒）；不設定時自動等於模型錄音長度
     */
    //% block="匹克球教練 設定監聽時間 $ms 毫秒"
    //% ms.min=500 ms.max=10000 ms.defl=2000
    export function setListenTime(ms: number) {
        揮拍監聽時間 = Math.min(監聽時間上限, Math.max(監聽時間下限, ms))
        監聽時間已手動設定 = true
    }

    /**
     * 設定窗長之後多聽的時間（毫秒，預設 1000）；只在沒有手動設定監聽時間時有效
     */
    //% block="匹克球教練 設定監聽延長時間 $ms 毫秒"
    //% ms.min=0 ms.max=5000 ms.defl=1000
    export function setListenExtra(ms: number) {
        監聽延長時間 = Math.min(5000, Math.max(0, ms))
        if (!監聽時間已手動設定 && 模型窗長 >= 監聽時間下限 && 模型窗長 <= 監聽時間上限) {
            揮拍監聽時間 = Math.min(監聽時間上限, 模型窗長 + 監聽延長時間)
        }
    }

    /**
     * 設定揮拍偵測門檻（mg，加速度偏離 1g 的峰值；預設 250）。低於此值視為沒有揮拍
     */
    //% block="匹克球教練 設定揮拍偵測門檻 $mg mg"
    //% mg.min=100 mg.max=3000 mg.defl=250
    export function setSwingThreshold(mg: number) {
        揮拍門檻 = Math.min(3000, Math.max(100, mg))
    }

    /**
     * 設定完整窗門檻（%，預設 85）：推論窗內含揮拍能量的比例達到此值才採計
     */
    //% block="匹克球教練 設定完整窗門檻 $percent"
    //% percent.min=50 percent.max=100 percent.defl=85
    export function setFullWindowPercent(percent: number) {
        完整窗門檻 = Math.min(100, Math.max(50, percent))
    }

    /**
     * 設定每輪回報後的冷卻時間（毫秒），冷卻結束自動進入下一輪倒數
     */
    //% block="匹克球教練 設定冷卻時間 $ms 毫秒"
    //% ms.min=0 ms.max=10000 ms.defl=1200
    export function setCooldown(ms: number) {
        冷卻時間 = Math.max(0, ms)
    }

    /**
     * 舊版相容：準備門檻已不使用（v1.1 不再確認預備姿勢）
     */
    //% deprecated=1 blockHidden=1
    export function setThresholds(ready: number, result: number) {
        結果信心門檻 = result
    }

    /**
     * 開啟或關閉手腕端 USB 診斷輸出
     */
    //% block="匹克球教練 診斷輸出 $on"
    //% on.shadow="toggleOnOff" on.defl=true
    export function setDiagnostics(on: boolean) {
        啟用診斷輸出 = on
    }

    /**
     * 無線傳送診斷給接收端 v1.1（網頁「診斷紀錄」面板顯示）。預設「完整」。
     * 舊接收端 v1.0 會忽略這些封包；想完全不送就選「關閉」。
     */
    //% block="匹克球教練 無線傳送診斷 $level"
    //% level.defl=CoachRadioDiag.Full
    export function setRadioDiagnostics(level: CoachRadioDiag) {
        無線診斷等級 = Math.max(0, Math.min(2, level))
    }

    // ==========================================================
    // 十、按鍵、推論事件與主循環（擴充載入即自動啟動）
    // ==========================================================

    input.onButtonPressed(Button.A, function () {
        if (!確保初始化()) {
            if (已初始化) 顯示模型錯誤()
            return
        }
        if (狀態 != 狀態_停止 || input.buttonIsPressed(Button.B)) return
        工作階段 += 1
        清除本輪證據()
        狀態 = 狀態_準備下一輪
        狀態進入時間 = input.runningTime()
        診斷("START,session=" + 工作階段)
        無線開機封包()
    })

    input.onButtonPressed(Button.AB, function () {
        if (狀態 == 狀態_模型錯誤) return
        const 原狀態 = 狀態
        工作階段 += 1
        清除本輪證據()
        進入狀態(狀態_停止)
        診斷("STOP,from=" + 原狀態 + ",session=" + 工作階段)
        無線停止封包()
    })

    const 推論來源: number = MlRunnerIds.MlRunnerInference
    control.onEvent(推論來源, EventBusValue.MICROBIT_EVT_ANY, function () {
        處理推論(control.eventValue())
    })

    radio.setGroup(無線電群組)
    radio.setTransmitPower(發射功率)
    serial.redirectToUSB()
    serial.setBaudRate(BaudRate.BaudRate115200)
    basic.showIcon(IconNames.Asleep, 0)

    // 倒數與監聽期間記錄加速度（只讀取，不改加速度計設定，避免影響模型）
    control.inBackground(function () {
        while (true) {
            if (狀態 == 狀態_倒數 || 狀態 == 狀態_監聽) 記錄加速度()
            basic.pause(等待切片)
        }
    })

    // 無線診斷佇列：一次送一包、間隔 30ms（不佔用主流程的冷卻計時）
    control.inBackground(function () {
        while (true) {
            if (無線佇列.length > 0) {
                const b = 無線佇列.shift()
                if (無線診斷等級 > 0) radio.sendBuffer(b)
                basic.pause(無線間隔)
            } else {
                basic.pause(等待切片)
            }
        }
    })

    let 已輸出開機 = false
    basic.forever(function () {
        if (!已初始化) {
            確保初始化()
            if (!已輸出開機) {
                已輸出開機 = true
                診斷("BOOT," + 版本 + ",action=" + 動作編號 + ",group=" + 無線電群組 +
                    ",countMs=" + 倒數每段時間 + ",listenMs=" + 揮拍監聽時間 +
                    ",window=" + 模型窗長 + ",extraMs=" + 監聽延長時間 +
                    ",swingMg=" + 揮拍門檻 + ",fullPct=" + 完整窗門檻 +
                    ",cooldownMs=" + 冷卻時間 + ",resultThr=" + 結果信心門檻 +
                    ",minHits=" + 最少揮拍證據次數 + ",radioDiag=" + 無線診斷等級)
                無線開機封包()
            }
        }
        if (狀態 == 狀態_準備下一輪 && 模型可用) {
            執行一輪(工作階段)
        }
        basic.pause(等待切片)
    })
}
