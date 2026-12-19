/**
 * Session Status v1.1.0 — right-rail panel for the focused chat: live status, the context window
 * (share bar, two-group ledger, context files, telemetry), prompt-cache & MCP schema diagnostics,
 * and the materials the conversation touched (files, outputs, web, skills, shell, tools).
 * v1.1.0 adds `session.history` backfill for existing chats, real cache-drop & MCP schema token
 * attribution, Copy Markdown / Copy MCP Trim Prompt exports, and inline clear.
 *
 * Plain ESM, no build step: UI is written with `jsx`/`jsxs` from `react/jsx-runtime`, and the
 * only imports are `@hermes/plugin-sdk`, `react` and `react/jsx-runtime`. Every read goes
 * through the public SDK (`host.state.*`, `host.request`/`host.requestProfile`, `ctx.rest`,
 * `$artifactRegistry`); styles are one scoped `<style>` element using `hss-` classes only.
 *
 * The Python half (`plugin.yaml` + `dashboard/plugin_api.py`) records materials per session.
 * When it is disabled or unreachable the panel degrades calmly: Context window, live status and
 * Artifacts keep working, and a quiet hint explains what enabling the Python half adds.
 */

import {
  $artifactRegistry,
  artifactPreviewTarget,
  atom,
  Codicon,
  compactNumber,
  host,
  KEYBINDS_AREA,
  openExternalLink,
  openPreview,
  PALETTE_AREA,
  queryClient,
  STATUSBAR_AREAS,
  Tip,
  usePluginI18n,
  useQuery,
  useValue,
  writeClipboardText
} from '@hermes/plugin-sdk'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

// ── identity & constants ─────────────────────────────────────────────────────────────────────

const PLUGIN_ID = 'session-status'
const ACTION_ID = 'session-status.toggle'
const STYLE_ID = 'hermes-plugin-session-status-css'
const WORKSPACE_PANE_ID = `plugin-workspace:${PLUGIN_ID}`
const FALLBACK_PANE_ID = `${PLUGIN_ID}:pane`
const QK = 'hermes-plugin-session-status'
const CATEGORIES = ['files', 'outputs', 'web', 'skills', 'shell', 'tools']
const OVERVIEW_CATEGORIES = ['files', 'outputs', 'web', 'skills']
const OP_PRIORITY = ['created', 'edited', 'read', 'searched']
const ALL_PREVIEW_ROWS = 3
const COPIED_MS = 1500
const SUMMARY_COPIED_MS = 1800
const CLEARED_MS = 1800
const REFRESH_DEBOUNCE_MS = 900
const REFRESH_MAX_WAIT_MS = 4000
const BUSY_POLL_MS = 8000

// ── locales (all 9 Hermes Desktop bundles) ───────────────────────────────────────────────────

const LOCALES = {
  "en": {
    pane: 'Status',
    panelLabel: 'Chat status and materials',
    heading: 'Chat status',
    refresh: 'Refresh',
    refreshing: 'Refreshing…',
    detached: 'No folder',
    remote: 'Remote',
    contextTitle: 'Context window',
    conversationGroup: 'Conversation',
    setupGroup: 'Setup & rules',
    contextFiles: 'Context files',
    freeSpace: 'Free space',
    loading: 'Loading…',
    contextEmpty: 'No context reading yet. Send a message to see it.',
    estimatedNote: 'Estimated',
    input: 'Input',
    output: 'Output',
    cacheHit: 'Cache hit',
    speed: 'Speed',
    cost: 'Cost',
    compressions: 'Compressions',
    materials: 'Materials',
    searchPlaceholder: 'Search materials',
    all: 'All',
    files: 'Files',
    outputs: 'Outputs',
    web: 'Web',
    skills: 'Skills',
    shell: 'Shell',
    tools: 'Tools',
    opRead: 'Read',
    opEdited: 'Edited',
    opCreated: 'Created',
    opSearched: 'Searched',
    copyCommand: 'Copy command',
    cannotPreview: "Can't preview this path",
    copied: 'Copied',
    emptyFresh: 'Nothing yet. Files, links and commands from this chat show up here.',
    emptyFiltered: 'No materials match your search.',
    openStatusPanel: 'Open status panel',
    details: 'Details',
    seeAll: 'See all',
    statusReady: 'Ready',
    statusWorking: 'Working',
    statusError: 'Error',
    togglePanel: "Toggle session status panel",
    contextPill: percent => `Context ${percent}%`,
    noSession: "Open or start a chat to see its status, context window and materials.",
    pythonHintTitle: "Live MCP profiling needs the Python half",
    pythonHint: "Materials are read from the chat transcript. Enable the Session Status Python half for live MCP schema and per-call cache profiling.",
    costEstimatedTip: "Estimated at public API list rates; custom or subscription routes may bill differently.",
    speedPendingTip: "Output speed (tok/s) is measured on the next model reply.",
    copyMarkdown: "Copy Markdown summary",
    copiedMarkdown: "Summary copied",
    clearMaterials: "Clear session materials",
    confirmClear: "Confirm clear",
    cancelClear: "Cancel",
    clearedMaterials: "Materials cleared",
    cacheTitle: "Cache & MCP schema",
    latestHit: "Last-call cache",
    latestHitTip: "Cache hit rate of the most recent API call (the Context card above shows the session-wide cumulative rate)",
    schemaTokens: "Schema tokens",
    terminalWait: "Terminal wait",
    dropAlert: "Cache dropped",
    dropCompaction: "Compaction",
    dropSchema: "Tool schema changed",
    dropModel: "Model changed",
    dropTtl: "TTL or prefix miss",
    schemaLeaderboard: "Tool schema by source",
    toolsUnit: "tools",
    copyTrimPrompt: "Copy MCP trim prompt",
    copiedTrimPrompt: "Prompt copied",
    recentCalls: "Recent API calls",
    alertContext: "Context window is almost full",
    alertCache: "Prompt cache hit just dropped",
    alertMcp: "MCP/connector schemas take a large share",
    bottleneck: "Bottleneck",
    builtIn: "Built-in",
    toolLatency: "Tool latency",
    pillOpen: "Open status panel",
    categories: { conversation: "Conversation", mcp: "MCP", memory: "Memory", rules: "Rules", skills: "Skills", subagent_definitions: "Subagent definitions", system_prompt: "System prompt", tool_definitions: "Tool definitions" }
  },
  "zh": {
    pane: '状态',
    panelLabel: '聊天状态与资料',
    heading: '聊天状态',
    refresh: '刷新',
    refreshing: '正在刷新…',
    detached: '无文件夹',
    remote: '远程',
    contextTitle: '上下文窗口',
    conversationGroup: '对话',
    setupGroup: '设置与规则',
    contextFiles: '上下文文件',
    freeSpace: '剩余空间',
    loading: '加载中…',
    contextEmpty: '暂无上下文读数。发送一条消息即可查看。',
    estimatedNote: '估算',
    input: '输入',
    output: '输出',
    cacheHit: '缓存命中',
    speed: '速度',
    cost: '费用',
    compressions: '压缩次数',
    materials: '资料',
    searchPlaceholder: '搜索资料',
    all: '全部',
    files: '文件',
    outputs: '产出',
    web: '网页',
    skills: '技能',
    shell: 'Shell',
    tools: '工具',
    opRead: '已读取',
    opEdited: '已编辑',
    opCreated: '已创建',
    opSearched: '已搜索',
    copyCommand: '复制命令',
    cannotPreview: '无法预览此路径',
    copied: '已复制',
    emptyFresh: '暂无内容。此聊天中的文件、链接和命令会显示在这里。',
    emptyFiltered: '没有符合搜索的资料。',
    openStatusPanel: '打开状态面板',
    details: '详情',
    seeAll: '查看全部',
    statusReady: '就绪',
    statusWorking: '处理中',
    statusError: '出错',
    togglePanel: "切换会话状态面板",
    contextPill: percent => `上下文 ${percent}%`,
    noSession: "打开或新建一个聊天，即可查看其状态、上下文窗口和资料。",
    pythonHintTitle: "实时 MCP 分析需要 Python 部分",
    pythonHint: "资料已从对话记录读取。启用 Session Status 的 Python 部分后，可获得实时 MCP schema 与逐次调用的缓存分析。",
    costEstimatedTip: "按公开 API 标价估算；自定义或订阅线路的实际计费可能不同。",
    speedPendingTip: "输出速度（tok/s）将在模型下一次回复时测得。",
    copyMarkdown: "复制 Markdown 摘要",
    copiedMarkdown: "摘要已复制",
    clearMaterials: "清除会话资料",
    confirmClear: "确认清除",
    cancelClear: "取消",
    clearedMaterials: "资料已清除",
    cacheTitle: "缓存与 MCP Schema",
    latestHit: "本轮缓存",
    latestHitTip: "最近一次 API 请求的即时缓存命中率（上方上下文卡片显示整场对话的累计命中率）",
    schemaTokens: "Schema 令牌",
    terminalWait: "终端等待",
    dropAlert: "缓存下降",
    dropCompaction: "上下文压缩",
    dropSchema: "工具 Schema 变更",
    dropModel: "模型切换",
    dropTtl: "TTL 或前缀未命中",
    schemaLeaderboard: "按来源的工具 Schema",
    toolsUnit: "个工具",
    copyTrimPrompt: "复制 MCP 精简提示词",
    copiedTrimPrompt: "提示词已复制",
    recentCalls: "最近 API 调用",
    alertContext: "上下文窗口即将用满",
    alertCache: "提示缓存命中刚刚下降",
    alertMcp: "MCP/连接器 Schema 占比过高",
    bottleneck: "瓶颈",
    builtIn: "内置",
    toolLatency: "工具耗时",
    pillOpen: "打开状态面板",
    categories: { conversation: "对话", mcp: "MCP", memory: "记忆", rules: "规则", skills: "技能", subagent_definitions: "子代理定义", system_prompt: "系统提示词", tool_definitions: "工具定义" }
  },
  "zh-hant": {
    pane: '狀態',
    panelLabel: '對話狀態與資料',
    heading: '對話狀態',
    refresh: '重新整理',
    refreshing: '正在重新整理…',
    detached: '無資料夾',
    remote: '遠端',
    contextTitle: '上下文視窗',
    conversationGroup: '對話',
    setupGroup: '設定與規則',
    contextFiles: '上下文檔案',
    freeSpace: '剩餘空間',
    loading: '載入中…',
    contextEmpty: '尚無上下文讀數。傳送訊息即可查看。',
    estimatedNote: '估算',
    input: '輸入',
    output: '輸出',
    cacheHit: '快取命中',
    speed: '速度',
    cost: '費用',
    compressions: '壓縮次數',
    materials: '資料',
    searchPlaceholder: '搜尋資料',
    all: '全部',
    files: '檔案',
    outputs: '產出',
    web: '網頁',
    skills: '技能',
    shell: 'Shell',
    tools: '工具',
    opRead: '已讀取',
    opEdited: '已編輯',
    opCreated: '已建立',
    opSearched: '已搜尋',
    copyCommand: '複製指令',
    cannotPreview: '無法預覽此路徑',
    copied: '已複製',
    emptyFresh: '尚無內容。此對話中的檔案、連結與指令會顯示在這裡。',
    emptyFiltered: '沒有符合搜尋的資料。',
    openStatusPanel: '開啟狀態面板',
    details: '詳細',
    seeAll: '檢視全部',
    statusReady: '就緒',
    statusWorking: '處理中',
    statusError: '錯誤',
    togglePanel: "切換對話狀態面板",
    contextPill: percent => `上下文 ${percent}%`,
    noSession: "開啟或新增對話，即可查看其狀態、上下文視窗與資料。",
    pythonHintTitle: "即時 MCP 分析需要 Python 部分",
    pythonHint: "資料已從對話記錄讀取。啟用 Session Status 的 Python 部分後，可取得即時 MCP schema 與逐次呼叫的快取分析。",
    costEstimatedTip: "依公開 API 標價估算；自訂或訂閱線路的實際計費可能不同。",
    speedPendingTip: "輸出速度（tok/s）將在模型下一次回覆時測得。",
    copyMarkdown: "複製 Markdown 摘要",
    copiedMarkdown: "摘要已複製",
    clearMaterials: "清除對話資料",
    confirmClear: "確認清除",
    cancelClear: "取消",
    clearedMaterials: "資料已清除",
    cacheTitle: "快取與 MCP Schema",
    latestHit: "本輪快取",
    latestHitTip: "最近一次 API 請求的即時快取命中率（上方上下文卡片顯示整場對話的累計命中率）",
    schemaTokens: "Schema 權杖",
    terminalWait: "終端等待",
    dropAlert: "快取下降",
    dropCompaction: "上下文壓縮",
    dropSchema: "工具 Schema 變更",
    dropModel: "模型切換",
    dropTtl: "TTL 或前綴未命中",
    schemaLeaderboard: "依來源的工具 Schema",
    toolsUnit: "個工具",
    copyTrimPrompt: "複製 MCP 精簡提示詞",
    copiedTrimPrompt: "提示詞已複製",
    recentCalls: "最近 API 呼叫",
    alertContext: "上下文視窗即將用滿",
    alertCache: "提示快取命中剛剛下降",
    alertMcp: "MCP/連接器 Schema 佔比過高",
    bottleneck: "瓶頸",
    builtIn: "內建",
    toolLatency: "工具耗時",
    pillOpen: "開啟狀態面板",
    categories: { conversation: "對話", mcp: "MCP", memory: "記憶", rules: "規則", skills: "技能", subagent_definitions: "子代理定義", system_prompt: "系統提示詞", tool_definitions: "工具定義" }
  },
  "ja": {
    pane: 'ステータス',
    panelLabel: 'チャットのステータスと資料',
    heading: 'チャットのステータス',
    refresh: '更新',
    refreshing: '更新中…',
    detached: 'フォルダなし',
    remote: 'リモート',
    contextTitle: 'コンテキストウィンドウ',
    conversationGroup: '会話',
    setupGroup: 'セットアップとルール',
    contextFiles: 'コンテキストファイル',
    freeSpace: '空き容量',
    loading: '読み込み中…',
    contextEmpty: 'コンテキストの計測はまだありません。メッセージを送ると表示されます。',
    estimatedNote: '推定',
    input: '入力',
    output: '出力',
    cacheHit: 'キャッシュヒット',
    speed: '速度',
    cost: 'コスト',
    compressions: '圧縮回数',
    materials: '資料',
    searchPlaceholder: '資料を検索',
    all: 'すべて',
    files: 'ファイル',
    outputs: '成果物',
    web: 'ウェブ',
    skills: 'スキル',
    shell: 'シェル',
    tools: 'ツール',
    opRead: '読み取り',
    opEdited: '編集',
    opCreated: '作成',
    opSearched: '検索',
    copyCommand: 'コマンドをコピー',
    cannotPreview: 'このパスはプレビューできません',
    copied: 'コピーしました',
    emptyFresh: 'まだ何もありません。このチャットのファイル、リンク、コマンドがここに表示されます。',
    emptyFiltered: '検索に一致する資料はありません。',
    openStatusPanel: 'ステータスパネルを開く',
    details: '詳細',
    seeAll: 'すべて表示',
    statusReady: '待機中',
    statusWorking: '実行中',
    statusError: 'エラー',
    togglePanel: "セッションステータスパネルを切り替え",
    contextPill: percent => `コンテキスト ${percent}%`,
    noSession: "チャットを開くか新しく始めると、ステータス、コンテキストウィンドウ、資料が表示されます。",
    pythonHintTitle: "ライブ MCP 分析には Python 側が必要です",
    pythonHint: "資料は会話の履歴から読み取っています。Session Status の Python 側を有効にすると、ライブの MCP スキーマと呼び出しごとのキャッシュ分析が使えます。",
    costEstimatedTip: "公開 API の定価で推定しています。カスタムやサブスクリプション経路では請求が異なる場合があります。",
    speedPendingTip: "出力速度（tok/s）は次のモデル応答で計測されます。",
    copyMarkdown: "Markdown サマリーをコピー",
    copiedMarkdown: "サマリーをコピーしました",
    clearMaterials: "セッションの資料を消去",
    confirmClear: "消去する",
    cancelClear: "キャンセル",
    clearedMaterials: "資料を消去しました",
    cacheTitle: "キャッシュと MCP スキーマ",
    latestHit: "直近キャッシュ",
    latestHitTip: "直近の API 呼び出しのキャッシュヒット率（上のコンテキストカードはセッション全体の累計率）",
    schemaTokens: "スキーマトークン",
    terminalWait: "ターミナル待ち",
    dropAlert: "キャッシュ低下",
    dropCompaction: "コンパクション",
    dropSchema: "ツールスキーマ変更",
    dropModel: "モデル変更",
    dropTtl: "TTL またはプレフィックス不一致",
    schemaLeaderboard: "ソース別ツールスキーマ",
    toolsUnit: "ツール",
    copyTrimPrompt: "MCP 削減プロンプトをコピー",
    copiedTrimPrompt: "プロンプトをコピーしました",
    recentCalls: "最近の API 呼び出し",
    alertContext: "コンテキストウィンドウがほぼ満杯です",
    alertCache: "プロンプトキャッシュのヒット率が低下しました",
    alertMcp: "MCP／コネクタのスキーマが大きな割合を占めています",
    bottleneck: "ボトルネック",
    builtIn: "組み込み",
    toolLatency: "ツールのレイテンシ",
    pillOpen: "ステータスパネルを開く",
    categories: { conversation: "会話", mcp: "MCP", memory: "メモリ", rules: "ルール", skills: "スキル", subagent_definitions: "サブエージェント定義", system_prompt: "システムプロンプト", tool_definitions: "ツール定義" }
  },
  "ar": {
    pane: 'الحالة',
    panelLabel: 'حالة المحادثة ومواردها',
    heading: 'حالة المحادثة',
    refresh: 'تحديث',
    refreshing: 'جارٍ التحديث…',
    detached: 'بلا مجلد',
    remote: 'بعيد',
    contextTitle: 'نافذة السياق',
    conversationGroup: 'المحادثة',
    setupGroup: 'الإعداد والقواعد',
    contextFiles: 'ملفات السياق',
    freeSpace: 'المساحة الحرة',
    loading: 'جارٍ التحميل…',
    contextEmpty: 'لا توجد قراءة للسياق بعد. أرسل رسالة لعرضها.',
    estimatedNote: 'تقديري',
    input: 'الإدخال',
    output: 'الإخراج',
    cacheHit: 'إصابات ذاكرة التخزين المؤقت',
    speed: 'السرعة',
    cost: 'التكلفة',
    compressions: 'مرات الضغط',
    materials: 'الموارد',
    searchPlaceholder: 'ابحث في الموارد',
    all: 'الكل',
    files: 'الملفات',
    outputs: 'المخرجات',
    web: 'الويب',
    skills: 'المهارات',
    shell: 'Shell',
    tools: 'الأدوات',
    opRead: 'قراءة',
    opEdited: 'تعديل',
    opCreated: 'إنشاء',
    opSearched: 'بحث',
    copyCommand: 'نسخ الأمر',
    cannotPreview: 'لا يمكن معاينة هذا المسار',
    copied: 'تم النسخ',
    emptyFresh: 'لا شيء بعد. تظهر هنا ملفات هذه المحادثة وروابطها وأوامرها.',
    emptyFiltered: 'لا توجد موارد تطابق بحثك.',
    openStatusPanel: 'فتح لوحة الحالة',
    details: 'التفاصيل',
    seeAll: 'عرض الكل',
    statusReady: 'جاهز',
    statusWorking: 'قيد العمل',
    statusError: 'خطأ',
    togglePanel: "تبديل لوحة حالة الجلسة",
    contextPill: percent => `السياق ${percent}%`,
    noSession: "افتح محادثة أو ابدأ واحدة لعرض حالتها ونافذة السياق ومواردها.",
    pythonHintTitle: "تحليل MCP المباشر يتطلب جزء Python",
    pythonHint: "تُقرأ الموارد من سجل المحادثة. فعّل جزء Python من Session Status للحصول على مخطط MCP المباشر وتحليل ذاكرة التخزين المؤقت لكل استدعاء.",
    costEstimatedTip: "تقدير بحسب أسعار API العامة؛ قد تختلف الفوترة في المسارات المخصصة أو الاشتراكات.",
    speedPendingTip: "تُقاس سرعة الإخراج (tok/s) عند الرد التالي للنموذج.",
    copyMarkdown: "نسخ ملخص Markdown",
    copiedMarkdown: "تم نسخ الملخص",
    clearMaterials: "مسح موارد الجلسة",
    confirmClear: "تأكيد المسح",
    cancelClear: "إلغاء",
    clearedMaterials: "تم مسح الموارد",
    cacheTitle: "الذاكرة المؤقتة ومخطط MCP",
    latestHit: "ذاكرة آخر طلب",
    latestHitTip: "معدل إصابة الذاكرة المؤقتة لآخر استدعاء API (بطاقة السياق أعلاه تعرض المعدل التراكمي للجلسة)",
    schemaTokens: "رموز المخطط",
    terminalWait: "انتظار الطرفية",
    dropAlert: "انخفضت الذاكرة المؤقتة",
    dropCompaction: "ضغط السياق",
    dropSchema: "تغيّر مخطط الأدوات",
    dropModel: "تغيّر النموذج",
    dropTtl: "فوات TTL أو البادئة",
    schemaLeaderboard: "مخطط الأدوات حسب المصدر",
    toolsUnit: "أدوات",
    copyTrimPrompt: "نسخ موجّه تقليص MCP",
    copiedTrimPrompt: "تم نسخ الموجّه",
    recentCalls: "استدعاءات API الأخيرة",
    alertContext: "نافذة السياق شبه ممتلئة",
    alertCache: "انخفضت إصابات ذاكرة الموجّه للتو",
    alertMcp: "مخططات MCP/الموصلات تستحوذ على حصة كبيرة",
    bottleneck: "اختناق",
    builtIn: "مدمج",
    toolLatency: "زمن استجابة الأدوات",
    pillOpen: "فتح لوحة الحالة",
    categories: { conversation: "المحادثة", mcp: "MCP", memory: "الذاكرة", rules: "القواعد", skills: "المهارات", subagent_definitions: "تعريفات الوكلاء الفرعيين", system_prompt: "موجّه النظام", tool_definitions: "تعريفات الأدوات" }
  },
  "ru": {
    pane: 'Статус',
    panelLabel: 'Статус и материалы чата',
    heading: 'Статус чата',
    refresh: 'Обновить',
    refreshing: 'Обновление…',
    detached: 'Нет папки',
    remote: 'Удалённо',
    contextTitle: 'Окно контекста',
    conversationGroup: 'Разговор',
    setupGroup: 'Настройка и правила',
    contextFiles: 'Файлы контекста',
    freeSpace: 'Свободно',
    loading: 'Загрузка…',
    contextEmpty: 'Данных о контексте пока нет. Отправьте сообщение, чтобы увидеть их.',
    estimatedNote: 'Оценка',
    input: 'Ввод',
    output: 'Вывод',
    cacheHit: 'Попадания в кэш',
    speed: 'Скорость',
    cost: 'Стоимость',
    compressions: 'Сжатия',
    materials: 'Материалы',
    searchPlaceholder: 'Искать в материалах',
    all: 'Все',
    files: 'Файлы',
    outputs: 'Результаты',
    web: 'Веб',
    skills: 'Навыки',
    shell: 'Shell',
    tools: 'Инструменты',
    opRead: 'Прочитан',
    opEdited: 'Изменён',
    opCreated: 'Создан',
    opSearched: 'Поиск',
    copyCommand: 'Копировать команду',
    cannotPreview: 'Невозможно открыть этот путь',
    copied: 'Скопировано',
    emptyFresh: 'Пока пусто. Файлы, ссылки и команды из этого чата появятся здесь.',
    emptyFiltered: 'Нет материалов, подходящих под поиск.',
    openStatusPanel: 'Открыть панель статуса',
    details: 'Подробнее',
    seeAll: 'Показать все',
    statusReady: 'Готово',
    statusWorking: 'В работе',
    statusError: 'Ошибка',
    togglePanel: "Показать или скрыть панель статуса сессии",
    contextPill: percent => `Контекст ${percent}%`,
    noSession: "Откройте или начните чат, чтобы увидеть его статус, окно контекста и материалы.",
    pythonHintTitle: "Для живого анализа MCP нужна Python-часть",
    pythonHint: "Материалы читаются из истории чата. Включите Python-часть Session Status для живой схемы MCP и анализа кэша по каждому вызову.",
    costEstimatedTip: "Оценка по публичным тарифам API; для своих или подписочных маршрутов счёт может отличаться.",
    speedPendingTip: "Скорость вывода (tok/s) будет измерена при следующем ответе модели.",
    copyMarkdown: "Копировать сводку в Markdown",
    copiedMarkdown: "Сводка скопирована",
    clearMaterials: "Очистить материалы сессии",
    confirmClear: "Подтвердить очистку",
    cancelClear: "Отмена",
    clearedMaterials: "Материалы очищены",
    cacheTitle: "Кэш и схемы MCP",
    latestHit: "Кэш вызова",
    latestHitTip: "Доля попаданий в кэш последнего вызова API (в карточке контекста выше показан накопленный показатель за всю сессию)",
    schemaTokens: "Токены схем",
    terminalWait: "Ожидание терминала",
    dropAlert: "Кэш упал",
    dropCompaction: "Сжатие",
    dropSchema: "Схема инструментов изменилась",
    dropModel: "Модель сменилась",
    dropTtl: "TTL или промах префикса",
    schemaLeaderboard: "Схемы инструментов по источникам",
    toolsUnit: "инстр.",
    copyTrimPrompt: "Копировать промпт для сокращения MCP",
    copiedTrimPrompt: "Промпт скопирован",
    recentCalls: "Последние вызовы API",
    alertContext: "Окно контекста почти заполнено",
    alertCache: "Попадания в кэш промпта только что упали",
    alertMcp: "Схемы MCP/коннекторов занимают большую долю",
    bottleneck: "Узкое место",
    builtIn: "Встроенные",
    toolLatency: "Задержка инструментов",
    pillOpen: "Открыть панель статуса",
    categories: { conversation: "Диалог", mcp: "MCP", memory: "Память", rules: "Правила", skills: "Навыки", subagent_definitions: "Определения субагентов", system_prompt: "Системный промпт", tool_definitions: "Определения инструментов" }
  },
  "fr": {
    pane: 'Statut',
    panelLabel: 'État et contenus de la discussion',
    heading: 'État de la discussion',
    refresh: 'Actualiser',
    refreshing: 'Actualisation…',
    detached: 'Aucun dossier',
    remote: 'Distant',
    contextTitle: 'Fenêtre de contexte',
    conversationGroup: 'Conversation',
    setupGroup: 'Configuration et règles',
    contextFiles: 'Fichiers de contexte',
    freeSpace: 'Espace libre',
    loading: 'Chargement…',
    contextEmpty: 'Pas encore de mesure du contexte. Envoyez un message pour la voir.',
    estimatedNote: 'Estimation',
    input: 'Entrée',
    output: 'Sortie',
    cacheHit: 'Cache utilisé',
    speed: 'Vitesse',
    cost: 'Coût',
    compressions: 'Compressions',
    materials: 'Contenus',
    searchPlaceholder: 'Rechercher dans les contenus',
    all: 'Tout',
    files: 'Fichiers',
    outputs: 'Productions',
    web: 'Web',
    skills: 'Compétences',
    shell: 'Shell',
    tools: 'Outils',
    opRead: 'Lu',
    opEdited: 'Modifié',
    opCreated: 'Créé',
    opSearched: 'Recherché',
    copyCommand: 'Copier la commande',
    cannotPreview: "Impossible d'afficher cet élément",
    copied: 'Copié',
    emptyFresh: 'Rien pour l’instant. Les fichiers, liens et commandes de cette discussion apparaissent ici.',
    emptyFiltered: 'Aucun contenu ne correspond à votre recherche.',
    openStatusPanel: 'Ouvrir le panneau de statut',
    details: 'Détails',
    seeAll: 'Tout voir',
    statusReady: 'Prêt',
    statusWorking: 'En cours',
    statusError: 'Erreur',
    togglePanel: "Afficher ou masquer le panneau de statut",
    contextPill: percent => `Contexte ${percent} %`,
    noSession: "Ouvrez ou démarrez une discussion pour voir son état, sa fenêtre de contexte et ses contenus.",
    pythonHintTitle: "L’analyse MCP en direct requiert la partie Python",
    pythonHint: "Les contenus sont lus depuis la conversation. Activez la partie Python de Session Status pour le schéma MCP en direct et l’analyse du cache par appel.",
    costEstimatedTip: "Estimé aux tarifs publics de l’API ; les routes personnalisées ou par abonnement peuvent être facturées autrement.",
    speedPendingTip: "La vitesse de sortie (tok/s) sera mesurée à la prochaine réponse du modèle.",
    copyMarkdown: "Copier le résumé Markdown",
    copiedMarkdown: "Résumé copié",
    clearMaterials: "Effacer les contenus de la session",
    confirmClear: "Confirmer l’effacement",
    cancelClear: "Annuler",
    clearedMaterials: "Contenus effacés",
    cacheTitle: "Cache et schémas MCP",
    latestHit: "Cache dernier appel",
    latestHitTip: "Taux de succès du cache du dernier appel API (la carte Contexte ci-dessus affiche le cumul de toute la session)",
    schemaTokens: "Jetons de schéma",
    terminalWait: "Attente du terminal",
    dropAlert: "Cache en baisse",
    dropCompaction: "Compaction",
    dropSchema: "Schéma d'outils modifié",
    dropModel: "Modèle changé",
    dropTtl: "TTL ou préfixe manqué",
    schemaLeaderboard: "Schémas d'outils par source",
    toolsUnit: "outils",
    copyTrimPrompt: "Copier le prompt d'allègement MCP",
    copiedTrimPrompt: "Prompt copié",
    recentCalls: "Derniers appels API",
    alertContext: "La fenêtre de contexte est presque pleine",
    alertCache: "Le cache de prompt vient de chuter",
    alertMcp: "Les schémas MCP/connecteurs pèsent lourd",
    bottleneck: "Goulot",
    builtIn: "Intégré",
    toolLatency: "Latence des outils",
    pillOpen: "Ouvrir le panneau de statut",
    categories: { conversation: "Conversation", mcp: "MCP", memory: "Mémoire", rules: "Règles", skills: "Skills", subagent_definitions: "Définitions de sous-agents", system_prompt: "Invite système", tool_definitions: "Définitions d'outils" }
  },
  "de": {
    pane: 'Status',
    panelLabel: 'Chat-Status und Materialien',
    heading: 'Chat-Status',
    refresh: 'Aktualisieren',
    refreshing: 'Wird aktualisiert…',
    detached: 'Kein Ordner',
    remote: 'Remote',
    contextTitle: 'Kontextfenster',
    conversationGroup: 'Unterhaltung',
    setupGroup: 'Einrichtung & Regeln',
    contextFiles: 'Kontextdateien',
    freeSpace: 'Freier Platz',
    loading: 'Wird geladen…',
    contextEmpty: 'Noch keine Kontextmessung. Sende eine Nachricht, um sie zu sehen.',
    estimatedNote: 'Geschätzt',
    input: 'Eingabe',
    output: 'Ausgabe',
    cacheHit: 'Cache-Treffer',
    speed: 'Tempo',
    cost: 'Kosten',
    compressions: 'Verdichtungen',
    materials: 'Materialien',
    searchPlaceholder: 'Materialien durchsuchen',
    all: 'Alle',
    files: 'Dateien',
    outputs: 'Ergebnisse',
    web: 'Web',
    skills: 'Skills',
    shell: 'Shell',
    tools: 'Tools',
    opRead: 'Gelesen',
    opEdited: 'Bearbeitet',
    opCreated: 'Erstellt',
    opSearched: 'Durchsucht',
    copyCommand: 'Befehl kopieren',
    cannotPreview: 'Dieser Pfad lässt sich nicht anzeigen',
    copied: 'Kopiert',
    emptyFresh: 'Noch nichts. Dateien, Links und Befehle aus diesem Chat erscheinen hier.',
    emptyFiltered: 'Keine Materialien passen zu deiner Suche.',
    openStatusPanel: 'Statusbereich öffnen',
    details: 'Details',
    seeAll: 'Alle anzeigen',
    statusReady: 'Bereit',
    statusWorking: 'Aktiv',
    statusError: 'Fehler',
    togglePanel: "Statusbereich ein- oder ausblenden",
    contextPill: percent => `Kontext ${percent} %`,
    noSession: "Öffne oder starte einen Chat, um Status, Kontextfenster und Materialien zu sehen.",
    pythonHintTitle: "Live-MCP-Analyse braucht den Python-Teil",
    pythonHint: "Materialien werden aus dem Chatverlauf gelesen. Aktiviere den Python-Teil von Session Status für das Live-MCP-Schema und Cache-Profile pro Aufruf.",
    costEstimatedTip: "Geschätzt nach öffentlichen API-Listenpreisen; eigene oder Abo-Routen können anders abrechnen.",
    speedPendingTip: "Die Ausgabegeschwindigkeit (tok/s) wird bei der nächsten Modellantwort gemessen.",
    copyMarkdown: "Markdown-Zusammenfassung kopieren",
    copiedMarkdown: "Zusammenfassung kopiert",
    clearMaterials: "Sitzungsmaterialien löschen",
    confirmClear: "Löschen bestätigen",
    cancelClear: "Abbrechen",
    clearedMaterials: "Materialien gelöscht",
    cacheTitle: "Cache & MCP-Schema",
    latestHit: "Letzter-Aufruf-Cache",
    latestHitTip: "Cache-Trefferquote des letzten API-Aufrufs (die Kontext-Karte oben zeigt die kumulierte Sitzungsquote)",
    schemaTokens: "Schema-Tokens",
    terminalWait: "Terminal-Wartezeit",
    dropAlert: "Cache gesunken",
    dropCompaction: "Verdichtung",
    dropSchema: "Tool-Schema geändert",
    dropModel: "Modell gewechselt",
    dropTtl: "TTL oder Präfix verfehlt",
    schemaLeaderboard: "Tool-Schema nach Quelle",
    toolsUnit: "Tools",
    copyTrimPrompt: "MCP-Kürzungs-Prompt kopieren",
    copiedTrimPrompt: "Prompt kopiert",
    recentCalls: "Letzte API-Aufrufe",
    alertContext: "Kontextfenster ist fast voll",
    alertCache: "Prompt-Cache-Treffer sind gerade gesunken",
    alertMcp: "MCP-/Connector-Schemas belegen viel Platz",
    bottleneck: "Engpass",
    builtIn: "Integriert",
    toolLatency: "Tool-Latenz",
    pillOpen: "Statusbereich öffnen",
    categories: { conversation: "Konversation", mcp: "MCP", memory: "Memory", rules: "Regeln", skills: "Skills", subagent_definitions: "Subagent-Definitionen", system_prompt: "System-Prompt", tool_definitions: "Tool-Definitionen" }
  },
  "es": {
    pane: 'Estado',
    panelLabel: 'Estado y materiales del chat',
    heading: 'Estado del chat',
    refresh: 'Actualizar',
    refreshing: 'Actualizando…',
    detached: 'Sin carpeta',
    remote: 'Remoto',
    contextTitle: 'Ventana de contexto',
    conversationGroup: 'Conversación',
    setupGroup: 'Configuración y reglas',
    contextFiles: 'Archivos de contexto',
    freeSpace: 'Espacio libre',
    loading: 'Cargando…',
    contextEmpty: 'Aún no hay lectura de contexto. Envía un mensaje para verla.',
    estimatedNote: 'Estimado',
    input: 'Entrada',
    output: 'Salida',
    cacheHit: 'Aciertos de caché',
    speed: 'Velocidad',
    cost: 'Costo',
    compressions: 'Compresiones',
    materials: 'Materiales',
    searchPlaceholder: 'Buscar materiales',
    all: 'Todo',
    files: 'Archivos',
    outputs: 'Resultados',
    web: 'Web',
    skills: 'Habilidades',
    shell: 'Shell',
    tools: 'Herramientas',
    opRead: 'Leído',
    opEdited: 'Editado',
    opCreated: 'Creado',
    opSearched: 'Buscado',
    copyCommand: 'Copiar comando',
    cannotPreview: 'No se puede previsualizar esta ruta',
    copied: 'Copiado',
    emptyFresh: 'Aún no hay nada. Los archivos, enlaces y comandos de este chat aparecen aquí.',
    emptyFiltered: 'Ningún material coincide con tu búsqueda.',
    openStatusPanel: 'Abrir panel de estado',
    details: 'Detalles',
    seeAll: 'Ver todo',
    statusReady: 'Listo',
    statusWorking: 'Trabajando',
    statusError: 'Error',
    togglePanel: "Mostrar u ocultar el panel de estado",
    contextPill: percent => `Contexto ${percent} %`,
    noSession: "Abre o inicia un chat para ver su estado, su ventana de contexto y sus materiales.",
    pythonHintTitle: "El análisis MCP en vivo requiere la parte de Python",
    pythonHint: "Los materiales se leen del historial del chat. Activa la parte de Python de Session Status para el esquema MCP en vivo y el perfil de caché por llamada.",
    costEstimatedTip: "Estimado con tarifas públicas de la API; las rutas personalizadas o de suscripción pueden facturar distinto.",
    speedPendingTip: "La velocidad de salida (tok/s) se mide en la próxima respuesta del modelo.",
    copyMarkdown: "Copiar resumen en Markdown",
    copiedMarkdown: "Resumen copiado",
    clearMaterials: "Borrar materiales de la sesión",
    confirmClear: "Confirmar borrado",
    cancelClear: "Cancelar",
    clearedMaterials: "Materiales borrados",
    cacheTitle: "Caché y esquemas MCP",
    latestHit: "Caché última llamada",
    latestHitTip: "Tasa de aciertos de caché de la llamada API más reciente (la tarjeta de Contexto arriba muestra el acumulado de toda la sesión)",
    schemaTokens: "Tokens de esquema",
    terminalWait: "Espera del terminal",
    dropAlert: "Caché en descenso",
    dropCompaction: "Compactación",
    dropSchema: "Esquema de herramientas cambiado",
    dropModel: "Modelo cambiado",
    dropTtl: "TTL o prefijo fallido",
    schemaLeaderboard: "Esquema de herramientas por origen",
    toolsUnit: "herramientas",
    copyTrimPrompt: "Copiar prompt para recortar MCP",
    copiedTrimPrompt: "Prompt copiado",
    recentCalls: "Últimas llamadas a la API",
    alertContext: "La ventana de contexto está casi llena",
    alertCache: "El acierto de caché acaba de caer",
    alertMcp: "Los esquemas MCP/conectores ocupan mucho",
    bottleneck: "Cuello de botella",
    builtIn: "Integrado",
    toolLatency: "Latencia de herramientas",
    pillOpen: "Abrir panel de estado",
    categories: { conversation: "Conversación", mcp: "MCP", memory: "Memoria", rules: "Reglas", skills: "Skills", subagent_definitions: "Definiciones de subagente", system_prompt: "Prompt del sistema", tool_definitions: "Definiciones de herramientas" }
  }
}

// ── small pure helpers ───────────────────────────────────────────────────────────────────────

const NULL_ATOM = atom(null)
const FALSE_ATOM = atom(false)
const EMPTY_ATOM = atom('')
const EMPTY_REGISTRY_ATOM = atom({})

const stateAtom = (name, fallback) => {
  const candidate = host && host.state ? host.state[name] : undefined

  return candidate && typeof candidate.get === 'function' && typeof candidate.subscribe === 'function'
    ? candidate
    : fallback
}

const num = value => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0)
const numOrNull = value => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null)
const positive = value => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null)
const clampPct = value => Math.max(0, Math.min(100, value))
const ratio = (part, whole) => (whole > 0 ? part / whole : 0)
const str = value => (typeof value === 'string' ? value : value == null ? '' : String(value))
const arr = value => (Array.isArray(value) ? value : [])
const normKey = value => str(value).trim().toLowerCase() || 'default'

const fmt = value => {
  try {
    return typeof compactNumber === 'function' ? compactNumber(value) : String(Math.round(value))
  } catch {
    return String(Math.round(value))
  }
}

const pct = value =>
  `${Math.max(0, Math.min(100, value * 100)).toFixed(value > 0 && value < 0.001 ? 1 : 0)}%`

const usd = value => `$${value.toFixed(value < 1 ? 3 : 2)}`
const usdEstimate = value => `~$${value.toFixed(value < 0.01 ? 4 : 2)}`
const costText = ledger =>
  ledger.costUsd === null || ledger.costUsd === undefined
    ? '—'
    : ledger.costUsd === 0
      ? '$0.00'
      : ledger.costEstimated
        ? usdEstimate(ledger.costUsd)
        : usd(ledger.costUsd)

/** Only http(s) ever reaches `openExternalLink` — never javascript:, data:, file: or blob:. */
function isHttp(value) {
  try {
    const protocol = new URL(str(value)).protocol

    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

function openHttp(value) {
  if (isHttp(value)) {
    openExternalLink(new URL(value).href)

    return true
  }

  return false
}

const WINDOWS_ABS = /^[a-zA-Z]:[\\/]/
const SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]*):/

/** A local filesystem path we may hand to the file preview, or null. URL schemes are refused. */
function localPath(raw, cwd) {
  const value = str(raw).trim().replace(/^`|`$/g, '')

  if (!value || value.includes('\u0000')) {
    return null
  }

  if (WINDOWS_ABS.test(value) || value.startsWith('/')) {
    return value
  }

  if (SCHEME.test(value) || value.startsWith('~')) {
    return null
  }

  if (!cwd) {
    return null
  }

  const base = str(cwd).replace(/[\\/]+$/, '')
  const sep = WINDOWS_ABS.test(base) && !base.includes('/') ? '\\' : '/'

  return `${base}${sep}${value.replace(/^\.[\\/]/, '')}`
}

function fileUrl(path) {
  const forward = path.replace(/\\/g, '/')

  return `file://${forward.startsWith('/') ? '' : '/'}${encodeURI(forward).replace(/#/g, '%23').replace(/\?/g, '%3F')}`
}

const baseName = path => str(path).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || str(path)

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif', 'ico'])

function previewKindFor(path) {
  const ext = (baseName(path).split('.').pop() || '').toLowerCase()

  if (IMAGE_EXT.has(ext)) {
    return 'image'
  }

  if (ext === 'html' || ext === 'htm') {
    return 'html'
  }

  return ext === 'pdf' ? 'pdf' : 'text'
}

const primaryOp = ops => OP_PRIORITY.find(op => ops.includes(op)) || ops[0] || 'read'

const OP_KEYS = { created: 'opCreated', edited: 'opEdited', read: 'opRead', searched: 'opSearched' }
const opLabelFor = (t, op) => (OP_KEYS[op] ? t(OP_KEYS[op]) : op)

// ── context ledger (ported from the core status pane) ────────────────────────────────────────

/** (input, cache_read, cache_write, output) USD per 1M tokens — MUST match materials.py::_rate_card. */
function publicRate(model) {
  const m = str(model).toLowerCase()

  if (!m) {
    return null
  }

  if (m.includes('opus')) {
    return [15.0, 1.5, 18.75, 75.0]
  }

  if (m.includes('sonnet')) {
    return [3.0, 0.3, 3.75, 15.0]
  }

  if (m.includes('haiku')) {
    return [0.8, 0.08, 1.0, 4.0]
  }

  if (m.includes('gemini')) {
    return /pro|carbon|ultra/.test(m) ? [1.25, 0.31, 1.25, 10.0] : [0.3, 0.075, 0.3, 2.5]
  }

  if (m.includes('mini') || m.includes('nano')) {
    return [0.15, 0.075, 0.15, 0.6]
  }

  if (m.includes('deepseek')) {
    return [0.27, 0.07, 0.27, 1.1]
  }

  if (/gpt-5|gpt-6|astra|claude|\bo3\b|\bo4\b/.test(m)) {
    return [2.5, 0.625, 2.5, 10.0]
  }

  return [2.0, 0.5, 2.0, 8.0]
}

function estimatePublicCostUsd(model, uncachedInput, cacheRead, cacheWrite, outputTokens) {
  const rate = publicRate(model)

  if (!rate) {
    return 0
  }

  const n = v => {
    const x = Number(v)

    return Number.isFinite(x) && x > 0 ? Math.floor(x) : 0
  }

  const total = n(uncachedInput) * rate[0] + n(cacheRead) * rate[1] + n(cacheWrite) * rate[2] + n(outputTokens) * rate[3]

  return total / 1e6
}

function computeLedger(breakdown, usage, cache, model) {
  const breakdownLimit = positive(breakdown && breakdown.context_max)
  const categories = arr(breakdown && breakdown.categories)
    .filter(category => category && typeof category.id === 'string')
    .map(category => ({ category, tokens: num(category.tokens) }))
    .filter(({ category, tokens }) => (category.id === 'conversation' ? tokens >= 0 : tokens > 0))

  const categoryTotal = categories.reduce((sum, row) => sum + row.tokens, 0)
  const fallbackUsed = num(breakdown && breakdown.estimated_total) || categoryTotal
  let used
  let limit
  let estimated
  let percent

  if (breakdown && breakdownLimit) {
    limit = breakdownLimit
    used = num(breakdown.context_used) || fallbackUsed
    estimated = breakdown.context_estimated === true || !num(breakdown.context_used)
    percent = num(breakdown.context_percent) || (used / limit) * 100
  } else {
    const rawUsed = num(usage && usage.context_used) || num(breakdown && breakdown.context_used)

    used = rawUsed || fallbackUsed
    limit = num(usage && usage.context_max)
    estimated =
      (usage && usage.context_estimated === true) ||
      (breakdown && breakdown.context_estimated === true) ||
      (!rawUsed && fallbackUsed > 0)
    percent = num(usage && usage.context_percent) || (limit > 0 ? (used / limit) * 100 : 0)
  }

  const cs = cache && cache.summary ? cache.summary : null
  const cacheHitPct =
    numOrNull(usage && usage.cache_hit_pct) ?? (cs && cs.apiCalls > 0 ? cs.cacheHitPct : null)

  // Gateway `tui_usage` sends `prompt` (= full prompt_tokens), `input` (= uncached_input, EXCEPT when
  // uncached_input == 0 where `0 or prompt_tokens` falls back to full `prompt`), `output`, and `cache_hit_pct`
  // (= round(cache_read / prompt * 100)); `cache_read` / `cache_write` may or may not be present explicitly.
  let uncachedInput
  let cacheRead
  let cacheWrite
  let outputTokens

  const hasUsageTokens = Boolean(
    usage && (num(usage.prompt) || num(usage.input) || num(usage.output) || num(usage.cache_read) || num(usage.cache_write))
  )

  if (hasUsageTokens) {
    const rawInput = num(usage.input)
    const rawOutput = num(usage.output)
    const promptTotal =
      num(usage.prompt) || Math.max(rawInput, num(usage.total) - rawOutput - num(usage.reasoning))
    const hasExplicitCache =
      (usage.cache_read !== undefined && usage.cache_read !== null) ||
      (usage.cache_write !== undefined && usage.cache_write !== null)

    outputTokens = rawOutput

    if (hasExplicitCache) {
      cacheRead = num(usage.cache_read)
      cacheWrite = num(usage.cache_write)
      uncachedInput = promptTotal > 0 ? Math.max(0, promptTotal - cacheRead - cacheWrite) : rawInput
    } else if (promptTotal > 0) {
      const pct = clampPct(num(usage.cache_hit_pct))

      cacheRead = pct > 0 ? Math.round((promptTotal * pct) / 100) : 0

      if (pct >= 100 || (rawInput === promptTotal && cacheRead > 0)) {
        // `tui_usage` fell back from `input_tokens == 0` to `prompt_tokens`.
        uncachedInput = 0
        cacheWrite = Math.max(0, promptTotal - cacheRead)
      } else {
        uncachedInput = Math.min(rawInput, Math.max(0, promptTotal - cacheRead))
        cacheWrite = Math.max(0, promptTotal - uncachedInput - cacheRead)
      }
    } else {
      uncachedInput = rawInput
      cacheRead = 0
      cacheWrite = 0
    }
  } else {
    // Python cache summary: total_input_tokens is the full prompt incl. cache read/write.
    cacheRead = num(cs && cs.cachedTokens)
    cacheWrite = num(cs && cs.cacheWriteTokens)
    uncachedInput = Math.max(0, num(cs && cs.inputTokens) - cacheRead - cacheWrite)
    outputTokens = num(cs && cs.outputTokens)
  }

  const inputTokens = uncachedInput + cacheRead + cacheWrite

  const avgTps = positive(usage && usage.avg_tps) || positive(cs && cs.avgTps) || positive(cs && cs.latestTps) || null
  let costUsd = null
  let costEstimated = false
  const usageCalls = num(usage && usage.calls)
  const pythonCoversAllCalls = Boolean(
    cs && cs.apiCalls > 0 && cs.estCostUsd !== null && cs.estCostUsd !== undefined && Number.isFinite(cs.estCostUsd) && cs.apiCalls >= usageCalls
  )

  if (usage && typeof usage.cost_usd === 'number' && Number.isFinite(usage.cost_usd) && usage.cost_usd >= 0) {
    costUsd = usage.cost_usd
  } else if (usage && usage.plan_gauge) {
    costUsd = 0 // subscription plan: never invent an estimate
  } else if (pythonCoversAllCalls) {
    costUsd = cs.estCostUsd
    costEstimated = true
  } else if (uncachedInput + cacheRead + cacheWrite + outputTokens > 0) {
    costUsd = estimatePublicCostUsd(model, uncachedInput, cacheRead, cacheWrite, outputTokens)
    costEstimated = true
  } else if (cs && cs.estCostUsd !== null && cs.estCostUsd !== undefined && Number.isFinite(cs.estCostUsd)) {
    costUsd = cs.estCostUsd
    costEstimated = true
  }

  const segments = categories.map(({ category, tokens }) => ({
    id: category.id,
    label: str(category.label) || category.id,
    tokens,
    shareOfUsed: ratio(tokens, used || categoryTotal),
    group: category.id === 'conversation' ? 'conversation' : 'setup'
  }))

  return {
    used,
    limit,
    percent: clampPct(percent),
    estimated: Boolean(estimated),
    freeTokens: Math.max(0, limit - used),
    segments,
    conversationSegments: segments.filter(segment => segment.group === 'conversation'),
    setupSegments: segments.filter(segment => segment.group === 'setup'),
    cacheHitPct,
    inputTokens,
    outputTokens,
    avgTps,
    costUsd,
    costEstimated,
    compressions: Math.max(num(usage && usage.compressions), num(cs && cs.compactions)),
    contextFiles: arr(breakdown && breakdown.context_files).filter(file => file && (file.path || file.label))
  }
}

// ── materials payload (Python half) ──────────────────────────────────────────────────────────

const EMPTY_CACHE = {
  has: false,
  summary: {
    apiCalls: 0, cacheHitPct: null, latestHitPct: null, latestDropReason: null,
    inputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, schemaTokens: 0, schemaToolCount: 0,
    schemaChanges: 0, compactions: 0, totalToolMs: 0, terminalMs: 0, terminalSharePct: 0, avgTtfbMs: null,
    avgTps: null, latestTps: null, outputTokens: 0, estCostUsd: null
  },
  groups: [],
  turns: [],
  latency: []
}

const EMPTY_MATERIALS = { cache: EMPTY_CACHE, files: [], media: [], shell: [], skills: [], tools: [], totalToolCalls: 0, turns: 0, web: [] }

function normalizeCache(raw) {
  if (!raw || typeof raw !== 'object') {
    return EMPTY_CACHE
  }

  const s = raw.summary && typeof raw.summary === 'object' ? raw.summary : {}
  const reason = str(s.latest_drop_reason).trim()

  return {
    has: true,
    summary: {
      apiCalls: num(s.api_calls),
      cacheHitPct: numOrNull(s.cache_hit_pct),
      latestHitPct: numOrNull(s.latest_hit_pct),
      latestDropReason: reason || null,
      inputTokens: num(s.total_input_tokens),
      cachedTokens: num(s.total_cached_tokens),
      cacheWriteTokens: num(s.total_cache_write_tokens),
      schemaTokens: num(s.schema_tokens),
      schemaToolCount: num(s.schema_tool_count),
      schemaChanges: num(s.schema_changes),
      compactions: num(s.compactions),
      totalToolMs: num(s.total_tool_ms),
      terminalMs: num(s.terminal_ms),
      terminalSharePct: num(s.terminal_share_pct),
      avgTtfbMs: numOrNull(s.avg_ttfb_ms),
      avgTps: positive(s.avg_tps),
      latestTps: positive(s.latest_tps),
      outputTokens: num(s.total_output_tokens),
      estCostUsd: numOrNull(s.est_cost_usd)
    },
    groups: arr(raw.schema_groups)
      .filter(g => g && str(g.group))
      .map(g => ({
        group: str(g.group),
        kind: str(g.kind).toLowerCase(),
        toolCount: num(g.tool_count),
        estTokens: num(g.est_tokens),
        sharePct: num(g.share_pct)
      })),
    turns: arr(raw.recent_turns)
      .filter(r => r && typeof r === 'object')
      .map(r => ({
        call: num(r.call),
        turnId: str(r.turn_id),
        model: str(r.model),
        hitPct: numOrNull(r.hit_pct),
        dropReason: str(r.drop_reason).trim() || null,
        llmMs: numOrNull(r.llm_ms),
        ttfbMs: numOrNull(r.ttfb_ms)
      })),
    latency: arr(raw.tool_latency)
      .filter(r => r && str(r.tool))
      .map(r => ({ tool: str(r.tool), calls: num(r.calls), totalMs: num(r.total_ms), avgMs: num(r.avg_ms), maxMs: num(r.max_ms) }))
  }
}

const isBuiltinGroup = g => /^built-?in/i.test(g.kind) || /^built-?in/i.test(g.group)
const heavyGroups = cache => cache.groups.filter(g => !isBuiltinGroup(g)).sort((a, b) => b.estTokens - a.estTokens)

const fmtMs = ms => (ms >= 1000 ? `${(ms / 1000).toFixed(ms >= 10000 ? 0 : 1)}s` : `${Math.round(ms)}ms`)

const DROP_KEYS = {
  compaction: 'dropCompaction',
  schema_changed: 'dropSchema',
  model_changed: 'dropModel',
  ttl_or_prefix_miss: 'dropTtl'
}

const dropLabel = (t, reason) => (DROP_KEYS[reason] ? t(DROP_KEYS[reason]) : str(reason))
const groupLabel = (t, g) => (isBuiltinGroup(g) ? t('builtIn') : g.group)

/** Why the statusbar pill should leave its calm state, or null. */
function computeAlert(t, contextPct, cache) {
  if (contextPct !== null && contextPct >= 80) {
    return { tone: contextPct >= 95 ? 'danger' : 'warn', reason: `${t('alertContext')} (${Math.round(contextPct)}%)` }
  }

  if (cache.summary.latestDropReason) {
    return { tone: 'warn', reason: `${t('alertCache')}: ${dropLabel(t, cache.summary.latestDropReason)}` }
  }

  const heavy = cache.groups.find(g => !isBuiltinGroup(g) && g.sharePct >= 25)

  return heavy ? { tone: 'warn', reason: `${t('alertMcp')}: ${heavy.group} (${Math.round(heavy.sharePct)}%)` } : null
}

function buildTrimPrompt(cache) {
  const rows = heavyGroups(cache)
  const total = rows.reduce((sum, g) => sum + g.estTokens, 0)

  return [
    `My MCP/connector tool schemas cost about ${fmt(total)} tokens on every request (total tool schema: ~${fmt(cache.summary.schemaTokens)} tokens). Heaviest groups:`,
    ...rows.map(g => `- ${g.group}: ${g.toolCount} tools, ~${fmt(g.estTokens)} tokens per turn (${Math.round(g.sharePct)}% of schema)`),
    '',
    'Please review which of these MCP servers/connectors and tools I have not used in this session, and propose which to disable or trim (e.g. via `tools` config / toolsets) to cut per-turn schema tokens and protect prompt-cache hit rate. List what you would disable and wait for my confirmation before changing any config.'
  ].join('\n')
}

function normalizeMaterials(raw) {
  if (!raw || typeof raw !== 'object') {
    return EMPTY_MATERIALS
  }

  return {
    cache: normalizeCache(raw.cache_profile),
    files: arr(raw.files)
      .filter(file => file && str(file.path))
      .map(file => ({
        actions: arr(file.actions).map(str),
        name: str(file.name) || baseName(file.path),
        path: str(file.path)
      })),
    media: arr(raw.media)
      .filter(item => item && str(item.path))
      .map(item => ({
        kind: item.kind === 'image' ? 'image' : 'file',
        name: str(item.name) || baseName(item.path),
        path: str(item.path),
        remote: Boolean(item.remote)
      })),
    shell: arr(raw.shell)
      .filter(item => item && str(item.raw_command || item.command))
      .map(item => ({
        command: str(item.command || item.raw_command),
        error: Boolean(item.error),
        interrupted: str(item.status) === 'interrupted',
        raw: str(item.raw_command || item.command)
      })),
    skills: arr(raw.skills)
      .filter(item => item && str(item.name))
      .map(item => ({ action: str(item.action), name: str(item.name) })),
    tools: arr(raw.tools)
      .filter(item => item && str(item.name))
      .map(item => ({ calls: num(item.calls), errors: num(item.errors), name: str(item.name) })),
    totalToolCalls: num(raw.total_tool_calls),
    turns: num(raw.turns),
    web: arr(raw.web)
      .filter(item => item && str(item.value) && (item.kind === 'search' || isHttp(item.value)))
      .map(item => ({
        calls: Math.max(1, num(item.count)),
        kind: item.kind === 'search' ? 'search' : 'url',
        label: str(item.label) || str(item.value),
        value: str(item.value)
      }))
  }
}

// ── transcript backfill (session.history) ────────────────────────────────────────────────────

const PREVIEW_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'pdf', 'html'])
const extOf = path => (baseName(path).split('.').pop() || '').toLowerCase()
const isLocalish = value => Boolean(value) && !/^data:/i.test(value) && !isHttp(value) && (!SCHEME.test(value) || WINDOWS_ABS.test(value))

function extractHistoryMaterials(messages) {
  const files = new Map()
  const media = new Map()
  const web = new Map()
  const skills = new Map()
  const shell = new Map()
  const tools = new Map()
  const links = new Set()
  let turns = 0
  let totalToolCalls = 0

  const addFile = (path, action) => {
    const p = str(path).trim()

    if (!p || !isLocalish(p)) {
      return
    }

    const row = files.get(p) || { actions: [], name: baseName(p), path: p, count: 0 }

    if (!row.actions.includes(action)) {
      row.actions.push(action)
    }

    row.count += 1
    files.set(p, row)
  }

  const addMedia = (path, kind, remote) => {
    const p = str(path).trim().replace(/^`|`$/g, '')

    if (!p || /^data:/i.test(p) || (remote ? !isHttp(p) : !isLocalish(p)) || media.has(p)) {
      return
    }

    media.set(p, { kind: kind || (IMAGE_EXT.has(extOf(p)) ? 'image' : 'file'), name: baseName(p), path: p, remote })
  }

  const addWeb = (kind, value) => {
    const v = str(value).trim()

    if (!v || (kind === 'url' && !isHttp(v))) {
      return
    }

    const key = `${kind}:${v}`
    const row = web.get(key) || { calls: 0, kind, label: v, value: v }

    row.calls += 1
    web.set(key, row)
  }

  const addTool = (name, args) => {
    const a = args && typeof args === 'object' ? args : {}
    const imagePath = str(a.image_path).trim()

    if (imagePath && isLocalish(imagePath)) {
      addMedia(imagePath, 'image', false)
      addFile(imagePath, 'read')
    }

    if (name === 'read_file') {
      addFile(a.path, 'read')
    } else if (name === 'write_file') {
      addFile(a.path, 'created')

      if (PREVIEW_EXT.has(extOf(str(a.path)))) {
        addMedia(a.path, IMAGE_EXT.has(extOf(str(a.path))) ? 'image' : 'file', false)
      }
    } else if (name === 'patch') {
      addFile(a.path, 'edited')
    } else if (name === 'search_files') {
      const p = str(a.path).trim()

      if (p && p !== '.') {
        addFile(p, 'searched')
      }
    } else if (name === 'vision_analyze') {
      const u = str(a.image_url).trim()

      if (isHttp(u)) {
        addMedia(u, 'image', true)
      } else if (isLocalish(u)) {
        addMedia(u, 'image', false)
        addFile(u, 'read')
      }
    } else if (name === 'desktop_preview') {
      const u = str(a.url).trim()

      if (isHttp(u)) {
        addWeb('url', u)
      } else if (isLocalish(u)) {
        addMedia(u, IMAGE_EXT.has(extOf(u)) ? 'image' : 'file', false)
        addFile(u, 'read')
      }
    } else if (name === 'web_search') {
      addWeb('search', a.query)
    } else if (name === 'web_extract') {
      arr(a.urls).forEach(u => addWeb('url', u))
    } else if (name === 'browser_navigate' || name === 'browser_exec') {
      addWeb('url', a.url)
    } else if (name === 'skill_view' || name === 'skill_manage') {
      const names = [str(a.name).trim()]

      if (name === 'skill_manage') {
        for (const op of arr(a.operations)) {
          names.push(op && typeof op === 'object' ? str(op.name).trim() : '')
        }
      }

      for (const n of names) {
        if (!n) {
          continue
        }

        const row = skills.get(n) || { action: name === 'skill_manage' ? 'managed' : 'viewed', calls: 0, name: n }

        if (name === 'skill_manage') {
          row.action = 'managed'
        }

        row.calls += 1
        skills.set(n, row)
      }
    } else if (name === 'terminal') {
      const c = str(a.command).trim().slice(0, 500)

      if (c) {
        const row = shell.get(c) || { calls: 0, command: c, error: false, interrupted: false, raw: c }

        row.calls += 1
        shell.set(c, row)
      }
    } else if (name === 'tool_call') {
      for (const call of arr(a.calls)) {
        if (call && typeof call === 'object' && str(call.name) && call.name !== 'tool_call') {
          const inner = str(call.name)
          const row = tools.get(inner) || { calls: 0, errors: 0, name: inner }

          row.calls += 1
          tools.set(inner, row)
          totalToolCalls += 1
          addTool(inner, call.arguments)
        }
      }
    }
  }

  for (const m of arr(messages)) {
    if (!m || typeof m !== 'object') {
      continue
    }

    if (m.role === 'tool') {
      const name = str(m.name)

      if (!name) {
        continue
      }

      const wrapped = name === 'tool_call' && m.args && Array.isArray(m.args.calls) && m.args.calls.length > 0

      // A tool_call wrapper is only a carrier: count the inner calls, never the wrapper itself.
      if (!wrapped) {
        const row = tools.get(name) || { calls: 0, errors: 0, name }

        row.calls += 1
        tools.set(name, row)
        totalToolCalls += 1
      }

      addTool(name, m.args)

      continue
    }

    if (m.role === 'user' && m.display_kind !== 'hidden') {
      turns += 1
    }

    if (m.role !== 'user' && m.role !== 'assistant') {
      continue
    }

    const rawText = str(m.text)
    const text = rawText.length > 32768 ? rawText.slice(0, 32768) : rawText

    for (const hit of text.matchAll(/MEDIA:[ \t]*([^\s"'<>`]{1,1024})/g)) {
      addMedia(hit[1].replace(/[`)\].,;'"]+$/, ''), undefined, false)
    }

    for (const hit of text.matchAll(/::preview\{[^}\r\n]{0,512}?file="([^"\r\n]{1,1024})"/g)) {
      addMedia(hit[1], 'file', false)
    }

    for (const hit of text.matchAll(/!\[[^\]\r\n]{0,240}\]\((https?:\/\/[^\s)"'<>]{1,1024})\)/gi)) {
      if (isHttp(hit[1])) {
        addMedia(hit[1], 'image', true)
      }
    }

    if (m.role === 'assistant') {
      for (const hit of text.matchAll(/https?:\/\/[^\s<>"'`]{1,2048}/g)) {
        if (links.size >= 50) {
          break
        }

        const url = hit[0].replace(/[).,;\]>'"]+$/, '')

        if (isHttp(url) && !links.has(url)) {
          links.add(url)
          addWeb('url', url)
        }
      }
    }
  }

  return {
    ...EMPTY_MATERIALS,
    files: [...files.values()],
    media: [...media.values()],
    shell: [...shell.values()],
    skills: [...skills.values()],
    tools: [...tools.values()],
    totalToolCalls,
    turns,
    web: [...web.values()]
  }
}

function mergeMaterials(backend, history) {
  const b = backend || EMPTY_MATERIALS
  const h = history || EMPTY_MATERIALS

  const unite = (a, c, keyOf, merge) => {
    const map = new Map()

    for (const row of [...arr(a), ...arr(c)]) {
      const key = keyOf(row)
      const prev = map.get(key)

      map.set(key, prev ? merge(prev, row) : { ...row })
    }

    return [...map.values()]
  }

  const maxCount = (x, y) => Math.max(num(x), num(y))

  const tools = unite(b.tools, h.tools, row => row.name, (x, y) => ({ ...x, calls: maxCount(x.calls, y.calls), errors: maxCount(x.errors, y.errors) }))
  const toolSum = tools.reduce((sum, row) => sum + num(row.calls), 0)

  return {
    cache: b.cache,
    files: unite(b.files, h.files, row => row.path, (x, y) => ({
      ...x,
      actions: [...new Set([...arr(x.actions), ...arr(y.actions)])],
      count: maxCount(x.count, y.count)
    })),
    media: unite(b.media, h.media, row => row.path, x => x),
    shell: unite(b.shell, h.shell, row => row.command, (x, y) => ({ ...x, calls: maxCount(x.calls, y.calls) })),
    skills: unite(b.skills, h.skills, row => row.name, (x, y) => ({
      ...x,
      action: x.action === 'managed' || y.action === 'managed' ? 'managed' : x.action,
      calls: maxCount(x.calls, y.calls)
    })),
    tools,
    totalToolCalls: Math.max(num(b.totalToolCalls), num(h.totalToolCalls), toolSum),
    turns: Math.max(num(b.turns), num(h.turns)),
    web: unite(b.web, h.web, row => `${row.kind}:${row.value}`, (x, y) => ({ ...x, calls: maxCount(x.calls, y.calls) }))
  }
}

/**
 * Per-session "Clear" watermark. Row ids are monotonic in SQLite even across compaction, so they beat a length index;
 * timestamp/fingerprint fall back for rows without ids.
 */
const clearWatermarks = new Map()
const clearEpochs = new Map()

const rowFingerprint = row =>
  `${str(row.role)}:${str(row.tool_call_id)}:${str(row.name)}:${str(row.text || row.context).slice(0, 120)}`

function absorbRowsIntoWatermark(wm, rows) {
  const list = arr(rows).filter(r => r && typeof r === 'object')

  list.forEach(row => {
    if (typeof row.row_id === 'number' && row.row_id > wm.maxRowId) {
      wm.maxRowId = row.row_id
    }

    if (typeof row.timestamp === 'number' && row.timestamp > wm.maxTs) {
      wm.maxTs = row.timestamp
    }
  })
  list.forEach((row, idx) => {
    wm.seenFingerprints.add(rowFingerprint(row))
    wm.seenFingerprints.add(`${idx}:${rowFingerprint(row)}`)
  })
}

function makeWatermark(rows, epoch, pendingSeal = false) {
  const wm = {
    clearedAtSec: Date.now() / 1000,
    epoch,
    maxRowId: 0,
    maxTs: 0,
    pendingSeal: Boolean(pendingSeal),
    seenFingerprints: new Set()
  }

  if (!pendingSeal) {
    absorbRowsIntoWatermark(wm, rows)
  }

  return wm
}

function filterAfterClear(rows, wm) {
  if (!wm) {
    return rows
  }

  if (wm.pendingSeal && Array.isArray(rows)) {
    // Clear ran before initial `session.history` arrived: seal pre-clear rows on first snapshot.
    const preClear = rows.filter(
      row => row && typeof row === 'object' && !(typeof row.timestamp === 'number' && row.timestamp > wm.clearedAtSec)
    )

    absorbRowsIntoWatermark(wm, preClear)
    wm.pendingSeal = false
  }

  return rows.filter((row, idx) => {
    if (!row || typeof row !== 'object') {
      return false
    }

    if (typeof row.row_id === 'number' && row.row_id > 0) {
      return row.row_id > wm.maxRowId
    }

    const fp = rowFingerprint(row)

    if (typeof row.timestamp === 'number' && row.timestamp > 0 && wm.maxTs > 0) {
      if (row.timestamp < wm.maxTs) {
        return false
      }

      return row.timestamp === wm.maxTs ? !wm.seenFingerprints.has(fp) : true
    }

    return !wm.seenFingerprints.has(`${idx}:${fp}`) && !wm.seenFingerprints.has(fp)
  })
}

// ── markdown summary (pure, client side) ─────────────────────────────────────────────────────

/** Inline code span that survives backticks inside the value. */
function mdCode(value) {
  const text = str(value).replace(/\r?\n+/g, ' ').trim()
  const runs = text.match(/`+/g) || []
  const fence = '`'.repeat(runs.reduce((max, run) => Math.max(max, run.length), 0) + 1)
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : ''

  return `${fence}${pad}${text}${pad}${fence}`
}

const mdText = value => str(value).replace(/\r?\n+/g, ' ').replace(/([\\`*_[\]<>|])/g, '\\$1').trim()

function mdLink(label, url) {
  const href = new URL(url).href.replace(/\(/g, '%28').replace(/\)/g, '%29')

  return `[${mdText(label) || href}](${href})`
}

/** Outputs as the Materials card lists them: artifacts first, then recorded media (deduped). */
function outputEntries(artifacts, media) {
  const rows = arr(artifacts).map(record => ({ kind: 'artifact', title: str(record.title) || str(record.id), path: '' }))
  const seen = new Set()

  for (const item of arr(media)) {
    if (seen.has(item.path)) {
      continue
    }

    seen.add(item.path)

    if (item.remote && !isHttp(item.path)) {
      continue
    }

    rows.push({ kind: item.kind, title: item.name, path: item.path })
  }

  return rows
}

/**
 * A crisp Markdown summary of the focused chat: identity, context window (with the category
 * breakdown when it has loaded) and every recorded material. Labels follow the active locale.
 */
function buildMarkdownSummary(t, data) {
  const { ledger, materials } = data
  const lines = [`# ${t('heading')}`, '']
  const sessionId = data.storedId || data.runtimeId

  lines.push(`- **Session ID:** ${sessionId ? mdCode(sessionId) : '—'}`)

  if (data.runtimeId && data.storedId && data.runtimeId !== data.storedId) {
    lines.push(`- **Runtime ID:** ${mdCode(data.runtimeId)}`)
  }

  lines.push(`- **Model:** ${data.model ? mdCode(data.model) : '—'}`)

  if (data.owner.profile) {
    lines.push(`- **Profile:** ${mdText(data.owner.profile)}`)
  }

  if (data.cwd) {
    lines.push(`- **Folder:** ${mdCode(data.cwd)}`)
  }

  lines.push('', `## ${t('contextTitle')}`, '')

  if (ledger.used > 0 || ledger.limit > 0) {
    const approx = ledger.estimated ? '~' : ''
    const ratioText = ledger.limit > 0 ? `${approx}${fmt(ledger.used)} / ${fmt(ledger.limit)}` : `${approx}${fmt(ledger.used)}`
    const percentText = ledger.limit > 0 ? ` (${approx}${Math.round(ledger.percent)}%)` : ''

    lines.push(`- **Used:** ${ratioText}${percentText}${ledger.estimated ? ` — ${t('estimatedNote')}` : ''}`)

    if (ledger.limit > 0) {
      lines.push(`- **${t('freeSpace')}:** ${fmt(ledger.freeTokens)}`)
    }

    if (ledger.segments.length > 0) {
      lines.push('', `| ${t('contextTitle')} | Tokens | % |`, '| --- | ---: | ---: |')

      for (const segment of ledger.segments) {
        lines.push(`| ${mdText(categoryLabel(t, segment))} | ~${fmt(segment.tokens)} | ${pct(segment.shareOfUsed)} |`)
      }
    }
  } else {
    lines.push(`_${t('contextEmpty')}_`)
  }

  const cache = materials.cache || EMPTY_CACHE

  if (cache.has && (cache.summary.apiCalls > 0 || cache.groups.length > 0)) {
    const cs = cache.summary
    const latestPct = cs.latestHitPct !== null ? cs.latestHitPct : cs.cacheHitPct
    const mdSchemaTokens =
      cs.schemaTokens ||
      arr(ledger.segments)
        .filter(s => s.id === 'tool_definitions' || s.id === 'mcp')
        .reduce((sum, s) => sum + num(s.tokens), 0)

    lines.push('', `## ${t('cacheTitle')}`, '')

    if (cs.apiCalls > 0) {
      lines.push(`- **${t('latestHit')}:** ${latestPct === null ? '—' : `${Math.round(latestPct)}%`} (${cs.apiCalls} API calls)`)
    }

    if (cs.latestDropReason) {
      lines.push(`- **${t('dropAlert')}:** ${mdText(dropLabel(t, cs.latestDropReason))}`)
    }

    if (mdSchemaTokens > 0) {
      const toolNote = cs.schemaToolCount > 0 ? ` (${cs.schemaToolCount} ${t('toolsUnit')})` : ''

      lines.push(`- **${t('schemaTokens')}:** ~${fmt(mdSchemaTokens)}${toolNote}`)
    }

    if (cs.totalToolMs > 0) {
      lines.push(`- **${t('terminalWait')}:** ${Math.round(cs.terminalSharePct)}% (${fmtMs(cs.terminalMs)} / ${fmtMs(cs.totalToolMs)})`)
    }

    if (cache.groups.length > 0) {
      lines.push('', `| ${t('schemaLeaderboard')} | ${t('toolsUnit')} | Tokens | % |`, '| --- | ---: | ---: | ---: |')

      for (const g of [...cache.groups].sort((a, b) => b.estTokens - a.estTokens).slice(0, 8)) {
        lines.push(`| ${mdText(groupLabel(t, g))} | ${g.toolCount} | ~${fmt(g.estTokens)} | ${Math.round(g.sharePct)}% |`)
      }
    }
  }

  if (cache.latency.length > 0) {
    lines.push('', `## ${t('toolLatency')}`, '', `| ${t('tools')} | Calls | Total | Avg | Max |`, '| --- | ---: | ---: | ---: | ---: |')

    for (const row of cache.latency) {
      lines.push(`| ${mdText(row.tool)} | ${row.calls} | ${fmtMs(row.totalMs)} | ${fmtMs(row.avgMs)} | ${fmtMs(row.maxMs)} |`)
    }
  }

  const outputs = outputEntries(data.artifacts, materials.media)
  const sections = []

  if (materials.files.length > 0) {
    sections.push([
      t('files'),
      materials.files.map(file => {
        const ops = file.actions.length ? file.actions : [primaryOp(file.actions)]

        return `- ${mdCode(file.path)} — ${ops.map(op => opLabelFor(t, op)).join(', ')}`
      })
    ])
  }

  if (outputs.length > 0) {
    sections.push([
      t('outputs'),
      outputs.map(row =>
        row.path
          ? isHttp(row.path)
            ? `- ${mdLink(row.title, row.path)}`
            : `- ${mdText(row.title)} — ${mdCode(row.path)}`
          : `- ${mdText(row.title)} (artifact)`
      )
    ])
  }

  if (materials.web.length > 0) {
    sections.push([
      t('web'),
      materials.web.map(row => {
        const calls = row.calls > 1 ? ` ×${row.calls}` : ''

        return row.kind === 'url' ? `- ${mdLink(row.label, row.value)}${calls}` : `- 🔍 ${mdText(row.label || row.value)}${calls}`
      })
    ])
  }

  if (materials.skills.length > 0) {
    sections.push([
      t('skills'),
      materials.skills.map(skill => `- ${mdCode(skill.name)} — ${skill.action === 'managed' ? t('opEdited') : t('opRead')}`)
    ])
  }

  if (materials.shell.length > 0) {
    sections.push([
      t('shell'),
      materials.shell.map(row => `- ${mdCode(row.raw)}${row.interrupted ? ' (interrupted)' : row.error ? ' (error)' : ''}`)
    ])
  }

  if (materials.tools.length > 0) {
    sections.push([
      t('tools'),
      materials.tools.map(tool => `- ${mdCode(tool.name)} — ${tool.calls}${tool.errors > 0 ? ` (${tool.errors} errors)` : ''}`)
    ])
  }

  lines.push('', `## ${t('materials')}`, '')

  if (materials.turns > 0 || materials.totalToolCalls > 0) {
    lines.push(`- **Turns:** ${materials.turns} · **Tool calls:** ${materials.totalToolCalls}`, '')
  }

  if (sections.length === 0) {
    lines.push(`_${t('emptyFresh')}_`)
  }

  for (const [title, rows] of sections) {
    lines.push(`### ${title} (${rows.length})`, '', ...rows, '')
  }

  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`
}

// ── gateway routing ──────────────────────────────────────────────────────────────────────────

/** Where the focused chat's RPC belongs: the ambient socket, or its owner via requestProfile. */
function routeFor(owner, gatewayProfile, activeConnectionId) {
  if (!owner || !str(owner.profile) || typeof host.requestProfile !== 'function') {
    return null
  }

  const connectionId = str(owner.connectionId)
  const otherConnection =
    connectionId && connectionId !== 'local' && connectionId !== str(activeConnectionId || 'local')

  if (otherConnection) {
    return { connectionId, mode: 'remote', profile: owner.profile, targetProfile: owner.profile }
  }

  return normKey(owner.profile) !== normKey(gatewayProfile) ? owner.profile : null
}

const routeKey = route => (!route ? 'ambient' : typeof route === 'string' ? `p:${route}` : `c:${route.connectionId}:${route.profile}`)

function requestFor(route, method, params) {
  return route ? host.requestProfile(route, method, params) : host.request(method, params)
}

// ── panel lifecycle (module scoped, wired in register) ───────────────────────────────────────

const $open = atom(false)
let pluginCtx = null
let closePanel = null
let fallbackDispose = null

const paneId = () => (typeof host.openWorkspace === 'function' ? WORKSPACE_PANE_ID : FALLBACK_PANE_ID)

function paneVisibleNow() {
  try {
    return typeof host.paneVisibility === 'function' ? Boolean(host.paneVisibility(paneId()).get()) : true
  } catch {
    return true
  }
}

const tr = (key, ...args) => (pluginCtx ? pluginCtx.i18n.t(key, ...args) : key)

function openPanel() {
  const ctx = pluginCtx

  if (!ctx) {
    return
  }

  if (typeof host.openWorkspace === 'function') {
    // Re-opening the same id refreshes the render and fronts the existing tab.
    closePanel = host.openWorkspace(PLUGIN_ID, {
      surface: 'tool-panel',
      title: tr('pane'),
      minWidth: '300px',
      tabLead: () => jsx(Codicon, { name: 'pulse', size: '0.8125rem' }),
      render: () => jsx(SessionStatusPanel, { ctx }),
      onClose: () => {
        closePanel = null
        $open.set(false)
      }
    })
    $open.set(true)

    return
  }

  // Older builds: a right-placed contributed pane.
  if (!fallbackDispose) {
    fallbackDispose = ctx.register({
      id: 'pane',
      area: 'panes',
      title: tr('pane'),
      data: { placement: 'right', width: '340px', minWidth: '300px' },
      render: () => jsx(SessionStatusPanel, { ctx })
    })
  }

  if (typeof host.revealPane === 'function') {
    host.revealPane(FALLBACK_PANE_ID)
  }

  $open.set(true)
}

function hidePanel() {
  const close = closePanel
  const dispose = fallbackDispose

  closePanel = null
  fallbackDispose = null

  try {
    close && close()
  } finally {
    dispose && dispose()
    $open.set(false)
  }
}

function togglePanel() {
  if ($open.get() && paneVisibleNow()) {
    hidePanel()
  } else {
    openPanel()
  }
}

// ── refresh fan-in (events → debounced invalidation) ─────────────────────────────────────────

let pendingIds = null
let cancelPending = null
let pendingSince = 0

function flushRefresh() {
  const ids = pendingIds

  pendingIds = null
  pendingSince = 0
  cancelPending = null

  if (!ids || !queryClient) {
    return
  }

  void queryClient.invalidateQueries({
    predicate: query => {
      const key = query.queryKey

      if (!Array.isArray(key) || key[0] !== QK) {
        return false
      }

      return ids.has('*') || ids.has(key[2]) || ids.has(key[3])
    }
  })
}

function scheduleRefresh(sessionId) {
  const ctx = pluginCtx

  if (!ctx) {
    return
  }

  pendingIds = pendingIds || new Set()
  pendingIds.add(str(sessionId) || '*')
  pendingSince = pendingSince || Date.now()

  if (cancelPending) {
    cancelPending()
  }

  const wait = Date.now() - pendingSince >= REFRESH_MAX_WAIT_MS ? 0 : REFRESH_DEBOUNCE_MS

  cancelPending = ctx.setTimeout(flushRefresh, wait)
}

// ── data hook ────────────────────────────────────────────────────────────────────────────────

const S = {
  awaitingResponse: () => stateAtom('awaitingResponse', FALSE_ATOM),
  busy: () => stateAtom('busy', FALSE_ATOM),
  connectionId: () => stateAtom('connectionId', NULL_ATOM),
  cwd: () => stateAtom('cwd', EMPTY_ATOM),
  focusedSessionId: () => stateAtom('focusedSessionId', stateAtom('activeSessionId', NULL_ATOM)),
  focusedSessionOwner: () => stateAtom('focusedSessionOwner', NULL_ATOM),
  focusedStoredSessionId: () => stateAtom('focusedStoredSessionId', NULL_ATOM),
  focusedUsage: () => stateAtom('focusedUsage', NULL_ATOM),
  gateway: () => stateAtom('gateway', EMPTY_ATOM),
  gatewayProfile: () => stateAtom('gatewayProfile', stateAtom('profile', EMPTY_ATOM)),
  model: () => stateAtom('model', EMPTY_ATOM),
  profile: () => stateAtom('profile', EMPTY_ATOM)
}

const artifactsAtom = () => ($artifactRegistry && typeof $artifactRegistry.get === 'function' ? $artifactRegistry : EMPTY_REGISTRY_ATOM)

function useFocus() {
  return {
    runtimeId: useValue(S.focusedSessionId()),
    storedId: useValue(S.focusedStoredSessionId())
  }
}

async function fetchMaterials(ctx, runtimeId, storedId, clearKey) {
  const startEpoch = clearKey ? clearEpochs.get(clearKey) || 0 : 0
  const params = new URLSearchParams()

  params.set('session_id', runtimeId || storedId || '')

  if (storedId) {
    params.set('stored_session_id', storedId)
  }

  const raw = await ctx.rest(`/materials?${params.toString()}`, { timeoutMs: 8000 })

  // Ignore a pre-clear response that resolved after `clearMaterials` bumped the epoch.
  if (clearKey && (clearEpochs.get(clearKey) || 0) !== startEpoch) {
    return EMPTY_MATERIALS
  }

  return normalizeMaterials(raw)
}

function useSessionStatus(ctx) {
  const { runtimeId, storedId } = useFocus()
  const owner = useValue(S.focusedSessionOwner())
  const usage = useValue(S.focusedUsage())
  const busy = Boolean(useValue(S.busy()))
  const awaiting = Boolean(useValue(S.awaitingResponse()))
  const model = str(useValue(S.model()))
  const cwd = str(useValue(S.cwd()))
  const profile = str(useValue(S.profile()))
  const gatewayProfile = str(useValue(S.gatewayProfile()))
  const gateway = str(useValue(S.gateway()))
  const activeConnectionId = useValue(S.connectionId())
  const registry = useValue(artifactsAtom())
  const visible = usePaneVisible()

  const route = routeFor(owner, gatewayProfile, activeConnectionId)
  const routeId = routeKey(route)

  const breakdownQuery = useQuery({
    enabled: Boolean(runtimeId),
    queryFn: () => requestFor(route, 'session.context_breakdown', { session_id: runtimeId }),
    queryKey: [QK, 'breakdown', runtimeId || '', storedId || '', routeId],
    refetchOnWindowFocus: false,
    retry: 1,
    staleTime: 4000
  })

  const historyId = runtimeId || storedId || ''
  const clearKey = `${routeId}:${storedId || runtimeId || ''}`
  const [clearVersion, setClearVersion] = useState(0)

  const materialsKey = useMemo(() => [QK, 'materials', runtimeId || '', storedId || ''], [runtimeId, storedId])

  const materialsQuery = useQuery({
    enabled: Boolean(runtimeId || storedId),
    queryFn: () => fetchMaterials(ctx, runtimeId, storedId, clearKey),
    queryKey: materialsKey,
    refetchInterval: busy && visible ? BUSY_POLL_MS : false,
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 3000
  })

  const historyKey = useMemo(() => [QK, 'history', historyId, routeId], [historyId, routeId])

  const historyQuery = useQuery({
    enabled: Boolean(historyId),
    queryFn: () => requestFor(route, 'session.history', { session_id: historyId }),
    queryKey: historyKey,
    refetchInterval: busy && visible ? BUSY_POLL_MS : false,
    refetchOnWindowFocus: false,
    retry: 1,
    staleTime: 3000
  })

  const refetchBreakdown = breakdownQuery.refetch
  const refetchMaterials = materialsQuery.refetch
  const refetchHistory = historyQuery.refetch

  // busy → idle: the turn just landed, so the ledger and materials moved.
  const wasBusy = useRef(busy)

  useEffect(() => {
    const previous = wasBusy.current

    wasBusy.current = busy

    if (previous && !busy && (runtimeId || storedId)) {
      const timer = setTimeout(() => {
        void refetchBreakdown()
        void refetchMaterials()
        void refetchHistory()
      }, 600)

      return () => clearTimeout(timer)
    }

    return undefined
  }, [busy, refetchBreakdown, refetchHistory, refetchMaterials, runtimeId, storedId])

  const refresh = useCallback(() => {
    void refetchBreakdown()
    void refetchMaterials()
    void refetchHistory()
  }, [refetchBreakdown, refetchHistory, refetchMaterials])

  const historyRows = historyQuery.data && Array.isArray(historyQuery.data.messages) ? historyQuery.data.messages : null
  const historyLength = historyRows ? historyRows.length : 0

  const historyMaterials = useMemo(() => {
    return historyRows ? extractHistoryMaterials(filterAfterClear(historyRows, clearWatermarks.get(clearKey))) : EMPTY_MATERIALS
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clearKey, clearVersion, historyLength, historyRows])

  const materials = useMemo(
    () => mergeMaterials(materialsQuery.data || EMPTY_MATERIALS, historyMaterials),
    [historyMaterials, materialsQuery.data]
  )

  /** DELETE the recorded materials for the focused chat (runtime and stored ids), then reset. */
  const clearMaterials = useCallback(async () => {
    const ids = [...new Set([runtimeId, storedId].map(str).filter(Boolean))]
    // Bump the epoch first: any fetch that started before this point is stale.
    const epoch = (clearEpochs.get(clearKey) || 0) + 1

    clearEpochs.set(clearKey, epoch)

    for (const id of ids) {
      try {
        await ctx.rest(`/materials?session_id=${encodeURIComponent(id)}`, { method: 'DELETE', timeoutMs: 8000 })
      } catch (error) {
        if (!materialsQuery.isError) {
          throw error
        }
      }
    }

    if (queryClient) {
      // Drop in-flight pre-clear responses before recording the watermark and emptying the cache.
      await queryClient.cancelQueries({ queryKey: [QK] })
    }

    const latest = queryClient ? queryClient.getQueryData(historyKey) : null
    const loadedRows = latest && Array.isArray(latest.messages) ? latest.messages : historyRows
    const hasSnapshot = Array.isArray(loadedRows)

    clearWatermarks.set(clearKey, makeWatermark(loadedRows, epoch, !hasSnapshot))
    setClearVersion(version => version + 1)

    if (queryClient && !materialsQuery.isError) {
      queryClient.setQueryData(materialsKey, EMPTY_MATERIALS)
    }
  }, [clearKey, ctx, historyKey, historyRows, materialsKey, materialsQuery.isError, runtimeId, storedId])

  const ledger = useMemo(
    () => computeLedger(breakdownQuery.data || null, usage || null, materialsQuery.data ? materialsQuery.data.cache : null, model),
    [breakdownQuery.data, materialsQuery.data, model, usage]
  )

  const artifacts = useMemo(() => {
    const seen = new Set()
    const rows = []

    for (const key of [storedId, runtimeId]) {
      for (const record of key && registry ? arr(registry[key]) : []) {
        if (record && record.id && !seen.has(record.id)) {
          seen.add(record.id)
          rows.push(record)
        }
      }
    }

    return rows.sort((a, b) => num(b.updatedAt) - num(a.updatedAt))
  }, [registry, runtimeId, storedId])

  const status =
    gateway && gateway !== 'open' ? 'offline' : awaiting ? 'thinking' : busy ? 'working' : 'ready'

  return {
    artifacts,
    breakdownLoading: breakdownQuery.isFetching,
    busy,
    clearMaterials,
    cwd,
    ledger,
    loading: breakdownQuery.isFetching || materialsQuery.isFetching || historyQuery.isFetching,
    materials,
    materialsOffline: materialsQuery.isError && !historyQuery.isSuccess,
    pythonOffline: materialsQuery.isError,
    materialsReady: materialsQuery.isSuccess || historyQuery.isSuccess,
    model,
    owner: {
      connectionId: owner && owner.connectionId ? str(owner.connectionId) : null,
      profile: (owner && str(owner.profile)) || profile || null,
      remote: Boolean(route && typeof route !== 'string')
    },
    refresh,
    runtimeId: runtimeId || null,
    status,
    storedId: storedId || null
  }
}

function usePaneVisible() {
  const visibility = useMemo(() => {
    try {
      return typeof host.paneVisibility === 'function' ? host.paneVisibility(paneId()) : null
    } catch {
      return null
    }
  }, [])

  const visible = useValue(visibility || FALSE_ATOM)

  return visibility ? Boolean(visible) : true
}

// ── components ───────────────────────────────────────────────────────────────────────────────

function useT() {
  return usePluginI18n(PLUGIN_ID)
}

function IconButton({ active, children, disabled, label, onClick }) {
  return jsx(Tip, {
    label,
    children: jsx('button', {
      'aria-label': label,
      'aria-pressed': active === undefined ? undefined : Boolean(active),
      className: 'hss-icon-btn',
      disabled,
      onClick,
      type: 'button',
      children
    })
  })
}

function statusLabel(t, status) {
  if (status === 'offline') {
    return t('statusError')
  }

  return status === 'ready' ? t('statusReady') : t('statusWorking')
}

/** The pane: keyed on the focused chat so filters, disclosures and search never leak across. */
function SessionStatusPanel({ ctx }) {
  const { runtimeId, storedId } = useFocus()

  return jsx(PanelBody, { ctx }, storedId || runtimeId || 'none')
}

function PanelBody({ ctx }) {
  const t = useT()
  const data = useSessionStatus(ctx)
  const hasSession = Boolean(data.runtimeId || data.storedId)
  const folder = data.cwd ? baseName(data.cwd) : t('detached')
  const metaParts = [data.model, folder, data.owner.profile || 'default'].filter(Boolean)
  const [summaryCopied, setSummaryCopied] = useState(false)
  const copyTimer = useRef(null)

  useEffect(
    () => () => {
      if (copyTimer.current) {
        clearTimeout(copyTimer.current)
      }
    },
    []
  )

  const copySummary = () => {
    let markdown

    try {
      markdown = buildMarkdownSummary(t, data)
    } catch {
      host.notify({ kind: 'error', message: t('copyMarkdown') })

      return
    }

    Promise.resolve(writeClipboardText(markdown))
      .then(() => {
        setSummaryCopied(true)

        if (copyTimer.current) {
          clearTimeout(copyTimer.current)
        }

        copyTimer.current = setTimeout(() => {
          copyTimer.current = null
          setSummaryCopied(false)
        }, SUMMARY_COPIED_MS)
      })
      .catch(() => host.notify({ kind: 'error', message: t('copyMarkdown') }))
  }

  return jsxs('section', {
    'aria-label': t('panelLabel'),
    className: 'hss-root',
    children: [
      jsxs('div', {
        className: 'hss-header-block',
        children: [
          jsxs('header', {
            className: 'hss-header',
            children: [
              jsx('h2', { className: 'hss-title hss-truncate', children: t('heading') }),
              jsxs('span', {
                'aria-live': 'polite',
                className: 'hss-status',
                children: [
                  jsx('span', { 'aria-hidden': true, className: 'hss-status-dot', 'data-status': data.status }),
                  jsx('span', { children: statusLabel(t, data.status) })
                ]
              }),
              jsx(IconButton, {
                disabled: !hasSession,
                label: summaryCopied ? t('copiedMarkdown') : t('copyMarkdown'),
                onClick: copySummary,
                children: jsx(Codicon, { name: summaryCopied ? 'check' : 'markdown', size: '0.875rem' })
              }),
              jsx(IconButton, {
                disabled: !hasSession || data.loading,
                label: data.loading ? t('refreshing') : t('refresh'),
                onClick: data.refresh,
                children: jsx(Codicon, { name: 'refresh', size: '0.875rem', spinning: data.loading })
              })
            ]
          }),
          jsxs('p', {
            className: 'hss-meta-line',
            children: [
              metaParts.map((part, index) =>
                jsxs(
                  'span',
                  {
                    className: 'hss-truncate',
                    children: [index > 0 && jsx('span', { className: 'hss-meta-sep', children: ' · ' }), part]
                  },
                  `${index}:${part}`
                )
              ),
              data.owner.remote && jsx('span', { className: 'hss-meta-tag', children: t('remote') })
            ]
          })
        ]
      }),
      hasSession
        ? jsx(ContextCard, { data })
        : jsx('div', { className: 'hss-card hss-card-pad', children: jsx('p', { className: 'hss-muted', children: t('noSession') }) }),
      hasSession && jsx(CacheCard, { data }),
      hasSession && jsx(MaterialsSection, { data })
    ]
  })
}

// ── context card ─────────────────────────────────────────────────────────────────────────────

function categoryLabel(t, segment) {
  const key = `categories.${segment.id}`
  const value = t(key)

  return value && value !== key ? value : segment.label
}

function ContextCard({ data }) {
  const t = useT()
  const { ledger } = data
  const [hovered, setHovered] = useState(null)
  const [selected, setSelected] = useState(null)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [filesOpen, setFilesOpen] = useState(false)
  const active = hovered || selected
  const hasWindow = ledger.limit > 0
  const segmentTotal = ledger.segments.reduce((sum, segment) => sum + segment.tokens, 0)
  const barBase = hasWindow ? ledger.limit : Math.max(segmentTotal, ledger.used, 1)
  const nothing = !ledger.segments.length && ledger.used <= 0
  const approx = ledger.estimated ? '~' : ''
  const toggleSelected = id => setSelected(current => (current === id ? null : id))
  const stats = []

  if (ledger.cacheHitPct !== null) {
    stats.push(`${t('cacheHit')} ${Math.round(ledger.cacheHitPct)}%`)
  }

  if (ledger.costUsd !== null) {
    stats.push(costText(ledger))
  }

  if (data.materials.turns > 0 || data.materials.totalToolCalls > 0) {
    stats.push(`${data.materials.turns}/${data.materials.totalToolCalls}`)
  }

  const hover = id => ({
    onBlur: () => setHovered(null),
    onFocus: () => setHovered(id),
    onMouseEnter: () => setHovered(id),
    onMouseLeave: () => setHovered(null)
  })

  const hero = jsxs('div', {
    className: 'hss-context-hero',
    children: [
      jsxs('div', {
        className: 'hss-context-figure',
        children: [
          hasWindow &&
            jsx('span', { className: 'hss-context-pct hss-num', children: `${approx}${Math.round(ledger.percent)}%` }),
          jsx('span', {
            className: 'hss-context-ratio hss-num',
            children: `${approx}${fmt(ledger.used)}${hasWindow ? ` / ${fmt(ledger.limit)}` : ''}`
          })
        ]
      }),
      jsxs('button', {
        'aria-expanded': detailsOpen,
        className: 'hss-disclosure-btn',
        onClick: () => setDetailsOpen(open => !open),
        type: 'button',
        children: [
          jsx('span', { children: t('details') }),
          jsx(Codicon, { name: detailsOpen ? 'chevron-up' : 'chevron-down', size: '0.75rem' })
        ]
      })
    ]
  })

  const bar = jsx('div', {
    'aria-label': t('contextTitle'),
    className: 'hss-sharebar',
    role: 'group',
    children: ledger.segments.map(segment =>
      jsx(
        Tip,
        {
          label: `${categoryLabel(t, segment)} · ${fmt(segment.tokens)}`,
          children: jsx('button', {
            'aria-label': `${categoryLabel(t, segment)} ${fmt(segment.tokens)}`,
            'aria-pressed': selected === segment.id,
            className: 'hss-seg',
            'data-active': active === segment.id ? '' : undefined,
            'data-cat': segment.id,
            onClick: () => {
              setDetailsOpen(true)
              toggleSelected(segment.id)
            },
            style: { width: pct(segment.tokens / barBase) },
            type: 'button',
            ...hover(segment.id)
          })
        },
        segment.id
      )
    )
  })

  const row = segment => {
    const expandable = segment.id === 'rules' && ledger.contextFiles.length > 0

    return jsxs(
      'div',
      {
        className: 'hss-row-wrap',
        children: [
          jsxs('button', {
            'aria-expanded': expandable ? filesOpen : undefined,
            'aria-pressed': selected === segment.id,
            className: 'hss-row',
            'data-active': active === segment.id ? '' : undefined,
            onClick: () => {
              toggleSelected(segment.id)

              if (expandable) {
                setFilesOpen(open => !open)
              }
            },
            type: 'button',
            ...hover(segment.id),
            children: [
              jsx('span', { 'aria-hidden': true, className: 'hss-dot', 'data-cat': segment.id }),
              jsx('span', { className: 'hss-truncate', children: categoryLabel(t, segment) }),
              jsx('span', { className: 'hss-tokens hss-num', children: `~${fmt(segment.tokens)}` }),
              jsx('span', { className: 'hss-pct hss-num', children: pct(segment.shareOfUsed) }),
              jsx('span', {
                'aria-hidden': true,
                className: 'hss-expand',
                children: expandable && jsx(Codicon, { name: filesOpen ? 'chevron-down' : 'chevron-right', size: '0.75rem' })
              })
            ]
          }),
          expandable &&
            filesOpen &&
            jsx('ul', {
              'aria-label': t('contextFiles'),
              className: 'hss-files-detail',
              children: ledger.contextFiles.map(file =>
                jsx(
                  'li',
                  {
                    'data-loaded': file.loaded === false ? 'false' : 'true',
                    children: jsx(Tip, {
                      label: str(file.path) || str(file.label),
                      children: jsxs('span', {
                        className: 'hss-file-line',
                        tabIndex: 0,
                        children: [
                          jsx('span', { className: 'hss-truncate', children: str(file.label) || str(file.path) }),
                          jsx('span', { className: 'hss-num', children: `~${fmt(num(file.est_tokens))}` })
                        ]
                      })
                    })
                  },
                  `${str(file.path)}:${str(file.label)}`
                )
              )
            })
        ]
      },
      segment.id
    )
  }

  const groups = [
    { label: t('conversationGroup'), rows: ledger.conversationSegments },
    { label: t('setupGroup'), rows: ledger.setupSegments }
  ]

  const metric = (label, value, tip) =>
    jsx(
      Tip,
      {
        label: tip || label,
        children: jsxs('div', {
          className: 'hss-metric',
          tabIndex: tip ? 0 : undefined,
          children: [jsx('dt', { children: label }), jsx('dd', { className: 'hss-num', children: value })]
        })
      },
      label
    )

  const details = jsxs('div', {
    className: 'hss-context-details',
    children: [
      jsxs('div', {
        className: 'hss-ledger',
        children: [
          groups.map(
            group =>
              group.rows.length > 0 &&
              jsxs(
                'div',
                {
                  className: 'hss-ledger',
                  children: [jsx('p', { className: 'hss-group-label', children: group.label }), group.rows.map(row)]
                },
                group.label
              )
          ),
          hasWindow &&
            ledger.freeTokens > 0 &&
            jsx('p', { className: 'hss-group-label hss-num', children: `${t('freeSpace')} · ${fmt(ledger.freeTokens)}` })
        ]
      }),
      jsxs('dl', {
        className: 'hss-telemetry',
        children: [
          metric(t('input'), fmt(ledger.inputTokens)),
          metric(t('output'), fmt(ledger.outputTokens)),
          metric(t('cacheHit'), ledger.cacheHitPct === null ? '—' : `${Math.round(ledger.cacheHitPct)}%`),
          metric(
            t('speed'),
            ledger.avgTps === null ? '—' : `${ledger.avgTps.toFixed(1)} tok/s`,
            ledger.avgTps === null ? t('speedPendingTip') : undefined
          ),
          metric(t('cost'), costText(ledger), ledger.costEstimated ? t('costEstimatedTip') : undefined),
          metric(t('compressions'), String(ledger.compressions))
        ]
      })
    ]
  })

  return jsxs('section', {
    'aria-label': t('contextTitle'),
    className: 'hss-section hss-context',
    'data-active': active || undefined,
    children: [
      jsx('div', {
        className: 'hss-section-head',
        children: jsxs('span', {
          className: 'hss-section-lead',
          children: [
            jsx('span', { children: t('contextTitle') }),
            ledger.estimated && !nothing && jsx('span', { className: 'hss-count-pill', children: t('estimatedNote') })
          ]
        })
      }),
      jsx('div', {
        className: 'hss-card hss-card-pad',
        children: nothing
          ? jsx('p', { className: 'hss-muted', children: data.breakdownLoading ? t('loading') : t('contextEmpty') })
          : jsxs('div', {
              className: 'hss-stack',
              children: [
                hero,
                bar,
                stats.length > 0 &&
                  jsx('p', {
                    className: 'hss-context-foot hss-num',
                    children: stats.map((stat, index) =>
                      jsxs('span', { children: [index > 0 && jsx('span', { className: 'hss-meta-sep', children: ' · ' }), stat] }, stat)
                    )
                  }),
                detailsOpen && details
              ]
            })
      })
    ]
  })
}

// ── cache & MCP schema diagnostics ───────────────────────────────────────────────────────────

function CacheCard({ data }) {
  const t = useT()
  const cache = data.materials.cache || EMPTY_CACHE
  const cs = cache.summary
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const timer = useRef(null)

  useEffect(
    () => () => {
      if (timer.current) {
        clearTimeout(timer.current)
      }
    },
    []
  )

  if (!cache.has || (cs.apiCalls <= 0 && cache.groups.length === 0)) {
    return null
  }

  const groups = [...cache.groups].sort((a, b) => b.estTokens - a.estTokens).slice(0, 6)
  const maxTokens = Math.max(1, ...groups.map(g => g.estTokens))
  const trimmable = heavyGroups(cache).length > 0
  const turns = cache.turns.slice(-8)

  const copyPrompt = () => {
    Promise.resolve(writeClipboardText(buildTrimPrompt(cache)))
      .then(() => {
        setCopied(true)

        if (timer.current) {
          clearTimeout(timer.current)
        }

        timer.current = setTimeout(() => {
          timer.current = null
          setCopied(false)
        }, SUMMARY_COPIED_MS)
      })
      .catch(() => host.notify({ kind: 'error', message: t('copyTrimPrompt') }))
  }

  const metric = (label, value, tone, tip) => {
    const cell = jsxs(
      'div',
      { className: 'hss-metric', 'data-tone': tone, tabIndex: tip ? 0 : undefined, children: [jsx('dt', { children: label }), jsx('dd', { className: 'hss-num', children: value })] },
      label
    )

    return tip ? jsx(Tip, { label: tip, children: cell }, label) : cell
  }

  const breakdownSchemaTokens = arr(data.ledger && data.ledger.segments)
    .filter(s => s.id === 'tool_definitions' || s.id === 'mcp')
    .reduce((sum, s) => sum + num(s.tokens), 0)
  const effectiveSchemaTokens = cs.schemaTokens || breakdownSchemaTokens
  const latestPct = cs.latestHitPct !== null ? cs.latestHitPct : cs.cacheHitPct

  const metrics = []

  if (cs.apiCalls > 0) {
    metrics.push(
      metric(
        t('latestHit'),
        latestPct === null ? '—' : `${Math.round(latestPct)}%`,
        cs.latestDropReason ? 'warn' : undefined,
        t('latestHitTip')
      )
    )
  }

  if (effectiveSchemaTokens > 0) {
    metrics.push(metric(t('schemaTokens'), `~${fmt(effectiveSchemaTokens)}`))
  }

  if (cs.totalToolMs > 0) {
    metrics.push(metric(t('terminalWait'), `${Math.round(cs.terminalSharePct)}%`, cs.terminalSharePct >= 50 && cs.terminalMs >= 2000 ? 'warn' : undefined))
  }

  return jsxs('section', {
    'aria-label': t('cacheTitle'),
    className: 'hss-section',
    children: [
      jsx('div', {
        className: 'hss-section-head',
        children: jsxs('span', {
          className: 'hss-section-lead',
          children: [jsx('span', { children: t('cacheTitle') })]
        })
      }),
      jsx('div', {
        className: 'hss-card hss-card-pad',
        children: jsxs('div', {
          className: 'hss-stack',
          children: [
            metrics.length > 0 && jsx('dl', { className: 'hss-telemetry', children: metrics }),
            cs.latestDropReason &&
              jsxs('p', {
                className: 'hss-alert-chip',
                role: 'status',
                children: [
                  jsx(Codicon, { name: 'warning', size: '0.75rem' }),
                  jsx('span', { children: `${t('dropAlert')} · ${dropLabel(t, cs.latestDropReason)}` })
                ]
              }),
            groups.length > 0 &&
              jsxs('div', {
                className: 'hss-ledger',
                children: [
                  jsx('p', { className: 'hss-group-label', children: t('schemaLeaderboard') }),
                  groups.map(g =>
                    jsx(
                      Tip,
                      {
                        label: `${g.group} · ${g.toolCount} ${t('toolsUnit')} · ~${fmt(g.estTokens)} · ${Math.round(g.sharePct)}%`,
                        children: jsxs('div', {
                          className: 'hss-schema-row',
                          'data-heavy': !isBuiltinGroup(g) && g.sharePct >= 25 ? '' : undefined,
                          tabIndex: 0,
                          children: [
                            jsx('span', { className: 'hss-truncate', children: groupLabel(t, g) }),
                            jsx('span', { className: 'hss-meta-sep hss-num', children: `${g.toolCount} ${t('toolsUnit')}` }),
                            jsx('span', { className: 'hss-tokens hss-num', children: `~${fmt(g.estTokens)}` }),
                            jsx('span', { className: 'hss-pct hss-num', children: `${Math.round(g.sharePct)}%` }),
                            jsx('span', {
                              'aria-hidden': true,
                              className: 'hss-schema-track',
                              children: jsx('span', { style: { width: `${(g.estTokens / maxTokens) * 100}%` } })
                            })
                          ]
                        })
                      },
                      g.group
                    )
                  )
                ]
              }),
            jsxs('div', {
              className: 'hss-cache-actions',
              children: [
                trimmable &&
                  jsxs('button', {
                    className: 'hss-confirm-btn',
                    onClick: copyPrompt,
                    type: 'button',
                    children: [
                      jsx(Codicon, { name: copied ? 'check' : 'copy', size: '0.75rem' }),
                      jsx('span', { children: copied ? t('copiedTrimPrompt') : t('copyTrimPrompt') })
                    ]
                  }),
                turns.length > 0 &&
                  jsxs('button', {
                    'aria-expanded': open,
                    className: 'hss-disclosure-btn',
                    onClick: () => setOpen(v => !v),
                    type: 'button',
                    children: [
                      jsx('span', { children: t('recentCalls') }),
                      jsx(Codicon, { name: open ? 'chevron-up' : 'chevron-down', size: '0.75rem' })
                    ]
                  })
              ]
            }),
            open &&
              turns.length > 0 &&
              jsx('div', {
                className: 'hss-ledger',
                children: turns.map(r =>
                  jsxs(
                    'div',
                    {
                      className: 'hss-call-row',
                      children: [
                        jsx('span', { className: 'hss-num hss-call-n', children: `#${r.call}` }),
                        jsx('span', {
                          'aria-hidden': true,
                          className: 'hss-schema-track hss-call-bar',
                          'data-drop': r.dropReason ? '' : undefined,
                          children: jsx('span', { style: { width: `${clampPct(r.hitPct || 0)}%` } })
                        }),
                        jsx('span', { className: 'hss-pct hss-num', children: r.hitPct === null ? '—' : `${Math.round(r.hitPct)}%` }),
                        jsx('span', { className: 'hss-call-tag hss-truncate', children: r.dropReason ? dropLabel(t, r.dropReason) : '' }),
                        jsx('span', { className: 'hss-tokens hss-num', children: r.llmMs === null ? '' : fmtMs(r.llmMs) })
                      ]
                    },
                    `${r.call}:${r.turnId}`
                  )
                )
              })
          ]
        })
      })
    ]
  })
}

// ── materials ────────────────────────────────────────────────────────────────────────────────

function MaterialsSection({ data }) {
  const t = useT()
  const [filter, setFilter] = useState('all')
  const [query, setQuery] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [copied, setCopied] = useState(null)
  // idle → confirm → clearing → cleared (→ idle). Inline two-step, no native dialog.
  const [clearState, setClearState] = useState('idle')
  const searchRef = useRef(null)
  const life = useRef({ alive: true, generation: 0, timer: null })
  const { artifacts, materials, cwd, owner, runtimeId, storedId } = data

  useEffect(() => {
    const state = life.current

    state.alive = true

    return () => {
      state.alive = false
      state.generation += 1

      if (state.timer) {
        clearTimeout(state.timer)
      }

      if (state.clearTimer) {
        clearTimeout(state.clearTimer)
      }
    }
  }, [])

  const confirmClear = () => {
    const state = life.current

    setClearState('clearing')

    Promise.resolve()
      .then(() => data.clearMaterials())
      .then(() => {
        if (!state.alive) {
          return
        }

        setFilter('all')
        setQuery('')
        setSearchOpen(false)
        setCopied(null)
        setClearState('cleared')

        if (state.clearTimer) {
          clearTimeout(state.clearTimer)
        }

        state.clearTimer = setTimeout(() => {
          state.clearTimer = null
          setClearState('idle')
        }, CLEARED_MS)
      })
      .catch(error => {
        if (state.alive) {
          setClearState('idle')
        }

        host.notify({ kind: 'error', title: t('clearMaterials'), message: str(error && error.message) })
      })
  }

  const cannotPreview = useCallback(
    message => host.notify({ kind: 'warning', title: t('cannotPreview'), message: str(message) }),
    [t]
  )

  const openLocal = useCallback(
    raw => {
      if (isHttp(raw)) {
        openHttp(raw)

        return
      }

      const path = localPath(raw, cwd)

      // Remote UNC (//host/share) paths must never reach the file preview; only WSL UNC is local.
      if (!path || /^[/\\]{2}(?!wsl(?:\.localhost|\$)[/\\])/i.test(path) || typeof openPreview !== 'function') {
        cannotPreview(raw)

        return
      }

      try {
        openPreview(
          {
            kind: 'file',
            label: baseName(path),
            path,
            previewKind: previewKindFor(path),
            source: str(raw),
            url: fileUrl(path)
          },
          storedId,
          runtimeId,
          owner.profile || undefined,
          owner.connectionId || undefined
        )
      } catch {
        cannotPreview(raw)
      }
    },
    [cannotPreview, cwd, owner.connectionId, owner.profile, runtimeId, storedId]
  )

  const openArtifactRecord = useCallback(
    record => {
      if (typeof artifactPreviewTarget !== 'function' || typeof openPreview !== 'function') {
        cannotPreview(record.title)

        return
      }

      // The artifact belongs to the chat that generated it. Before the first stored id binds
      // the registry is keyed by the runtime id, so that tab opens ownerless.
      const pendingRuntime = record.sessionId === runtimeId && !storedId

      openPreview(artifactPreviewTarget(record), pendingRuntime ? null : record.sessionId, runtimeId)
    },
    [cannotPreview, runtimeId, storedId]
  )

  const outputs = useMemo(() => {
    const seen = new Set()
    const rows = []

    for (const record of artifacts) {
      rows.push({ key: `artifact:${record.id}`, kind: 'artifact', onOpen: () => openArtifactRecord(record), title: str(record.title) || record.id })
    }

    for (const media of materials.media) {
      if (seen.has(media.path)) {
        continue
      }

      seen.add(media.path)

      const remote = media.remote || isHttp(media.path)

      if (remote && !isHttp(media.path)) {
        continue
      }

      rows.push({
        key: `media:${media.kind}:${media.path}`,
        kind: media.kind,
        onOpen: () => (remote ? openHttp(media.path) : openLocal(media.path)),
        title: media.name,
        tooltip: remote ? media.path : undefined
      })
    }

    return rows
  }, [artifacts, materials.media, openArtifactRecord, openLocal])

  const needle = query.trim().toLowerCase()
  const match = (...parts) => !needle || parts.some(part => str(part).toLowerCase().includes(needle))

  const rows = {
    files: materials.files.filter(file => match(file.name, file.path)),
    outputs: outputs.filter(row => match(row.title, row.tooltip)),
    shell: materials.shell.filter(row => match(row.command, row.raw)),
    skills: materials.skills.filter(row => match(row.name)),
    tools: materials.tools.filter(row => match(row.name)),
    web: materials.web.filter(row => match(row.label, row.value))
  }

  const totals = {
    files: materials.files.length,
    outputs: outputs.length,
    shell: materials.shell.length,
    skills: materials.skills.length,
    tools: materials.tools.length,
    web: materials.web.length
  }

  const labels = {
    files: t('files'),
    outputs: t('outputs'),
    shell: t('shell'),
    skills: t('skills'),
    tools: t('tools'),
    web: t('web')
  }

  const total = CATEGORIES.reduce((sum, key) => sum + totals[key], 0)
  const recorded =
    materials.files.length + materials.media.length + materials.web.length + materials.skills.length + materials.shell.length + materials.tools.length
  const canClear = data.materialsReady && recorded > 0
  const clearing = clearState === 'clearing'

  const clearControls =
    clearState === 'cleared'
      ? jsxs('span', {
          'aria-live': 'polite',
          className: 'hss-clear-feedback',
          role: 'status',
          children: [jsx(Codicon, { name: 'check', size: '0.75rem' }), jsx('span', { children: t('clearedMaterials') })]
        })
      : clearState === 'confirm' || clearing
        ? jsxs('span', {
            'aria-label': t('clearMaterials'),
            className: 'hss-confirm',
            role: 'group',
            children: [
              jsx('button', {
                className: 'hss-confirm-btn',
                'data-tone': 'danger',
                disabled: clearing,
                onClick: confirmClear,
                type: 'button',
                children: clearing ? t('loading') : t('confirmClear')
              }),
              jsx('button', {
                className: 'hss-confirm-btn',
                disabled: clearing,
                onClick: () => setClearState('idle'),
                type: 'button',
                children: t('cancelClear')
              })
            ]
          })
        : canClear &&
          jsx(IconButton, {
            label: t('clearMaterials'),
            onClick: () => setClearState('confirm'),
            children: jsx(Codicon, { name: 'clear-all', size: '0.875rem' })
          })
  const present = CATEGORIES.filter(key => totals[key] > 0)
  const activeFilter = filter === 'all' || present.includes(filter) ? filter : 'all'
  const overviewPresent = OVERVIEW_CATEGORIES.filter(key => rows[key].length > 0)
  const pool = needle || overviewPresent.length === 0 ? CATEGORIES : OVERVIEW_CATEGORIES
  const shown =
    activeFilter === 'all' ? pool.filter(key => rows[key].length > 0) : rows[activeFilter].length > 0 ? [activeFilter] : []
  const maxCalls = Math.max(1, ...materials.tools.map(tool => tool.calls))
  const latencyBy = new Map((materials.cache ? materials.cache.latency : []).map(row => [row.tool, row]))
  const cacheSummary = (materials.cache || EMPTY_CACHE).summary

  const copyCommand = raw => {
    const state = life.current
    const generation = ++state.generation

    Promise.resolve(writeClipboardText(raw))
      .then(() => {
        if (!state.alive || generation !== state.generation) {
          return
        }

        setCopied(raw)

        if (state.timer) {
          clearTimeout(state.timer)
        }

        state.timer = setTimeout(() => setCopied(null), COPIED_MS)
      })
      .catch(() => host.notify({ kind: 'error', message: t('copyCommand') }))
  }

  const toggleSearch = () => {
    setSearchOpen(open => {
      if (open) {
        setQuery('')

        return false
      }

      requestAnimationFrame(() => searchRef.current && searchRef.current.focus())

      return true
    })
  }

  const opLabel = op => opLabelFor(t, op)
  const icon = (name, size = '1rem', className = 'hss-mrow-icon') => jsx(Codicon, { className, name, size })

  const renderRows = (key, limit) => {
    switch (key) {
      case 'files':
        return rows.files.slice(0, limit).map(file => {
          const op = primaryOp(file.actions)

          return jsx(
            Tip,
            {
              label: file.path,
              children: jsxs('button', {
                className: 'hss-mrow',
                onClick: () => openLocal(file.path),
                type: 'button',
                children: [
                  icon('file'),
                  jsx('span', { className: 'hss-mrow-title hss-truncate', children: file.name }),
                  jsx('span', { className: 'hss-mrow-meta', 'data-op': op, children: opLabel(op) })
                ]
              })
            },
            file.path
          )
        })
      case 'outputs':
        return rows.outputs.slice(0, limit).map(row => {
          const button = jsxs('button', {
            'aria-label': row.tooltip && row.tooltip !== row.title ? `${row.title} (${row.tooltip})` : undefined,
            className: 'hss-mrow',
            onClick: row.onOpen,
            type: 'button',
            children: [
              icon(row.kind === 'image' ? 'file-media' : row.kind === 'artifact' ? 'code' : 'file'),
              jsx('span', { className: 'hss-mrow-title hss-truncate', children: row.title }),
              icon('chevron-right', '0.8125rem')
            ]
          })

          return row.tooltip ? jsx(Tip, { label: row.tooltip, children: button }, row.key) : jsx('div', { className: 'hss-row-host', children: button }, row.key)
        })
      case 'web':
        return rows.web.slice(0, limit).map(row =>
          row.kind === 'url'
            ? jsx(
                Tip,
                {
                  label: row.value,
                  children: jsxs('button', {
                    className: 'hss-mrow',
                    onClick: () => openHttp(row.value),
                    type: 'button',
                    children: [
                      icon('globe'),
                      jsx('span', { className: 'hss-mrow-title hss-truncate', children: row.label }),
                      row.calls > 1 && jsx('span', { className: 'hss-mrow-meta hss-num', children: `×${row.calls}` })
                    ]
                  })
                },
                `url:${row.value}`
              )
            : jsxs(
                'div',
                {
                  className: 'hss-mrow',
                  'data-static': '',
                  children: [
                    icon('search'),
                    jsx('span', { className: 'hss-mrow-title hss-truncate', children: row.label }),
                    row.calls > 1 && jsx('span', { className: 'hss-mrow-meta hss-num', children: `×${row.calls}` })
                  ]
                },
                `search:${row.value}`
              )
        )
      case 'skills':
        return rows.skills.slice(0, limit).map(skill =>
          jsxs(
            'div',
            {
              className: 'hss-mrow',
              'data-static': '',
              children: [
                icon('book'),
                jsx('span', { className: 'hss-mrow-title hss-truncate', children: skill.name }),
                jsx('span', {
                  className: 'hss-mrow-meta',
                  'data-op': skill.action === 'managed' ? 'edited' : 'read',
                  children: skill.action === 'managed' ? t('opEdited') : t('opRead')
                })
              ]
            },
            `${skill.action}:${skill.name}`
          )
        )
      case 'shell':
        return rows.shell.slice(0, limit).map(row => {
          const done = copied === row.raw

          return jsxs(
            'div',
            {
              className: 'hss-mrow',
              'data-static': '',
              children: [
                icon('terminal'),
                jsx(Tip, {
                  label: row.raw,
                  children: jsx('span', { className: 'hss-mrow-title hss-mono hss-truncate', tabIndex: 0, children: row.command })
                }),
                (row.error || row.interrupted) && icon(row.interrupted ? 'debug-stop' : 'error', '0.8125rem', 'hss-flag'),
                jsx(IconButton, {
                  label: done ? t('copied') : t('copyCommand'),
                  onClick: () => copyCommand(row.raw),
                  children: jsx(Codicon, { name: done ? 'check' : 'copy', size: '0.8125rem' })
                })
              ]
            },
            row.raw
          )
        })
      case 'tools':
        return rows.tools.slice(0, limit).map(tool => {
          const lat = latencyBy.get(tool.name)
          const bottleneck = tool.name === 'terminal' && cacheSummary.terminalSharePct >= 50 && cacheSummary.terminalMs >= 2000

          return jsxs(
            'div',
            {
              className: 'hss-mrow',
              'data-static': '',
              children: [
                icon('tools'),
                jsx('span', { className: 'hss-mrow-title hss-truncate', children: tool.name }),
                jsx('span', {
                  'aria-hidden': true,
                  className: 'hss-tool-track',
                  children: jsx('span', { style: { width: `${(tool.calls / maxCalls) * 100}%` } })
                }),
                bottleneck && jsx('span', { className: 'hss-badge', children: t('bottleneck') }),
                lat &&
                  jsx(Tip, {
                    label: `${t('toolLatency')} · max ${fmtMs(lat.maxMs)}`,
                    children: jsx('span', { className: 'hss-mrow-meta hss-num', tabIndex: 0, children: `${fmtMs(lat.totalMs)} / ${fmtMs(lat.avgMs)}` })
                  }),
                tool.errors > 0 && jsx('span', { className: 'hss-flag hss-num', children: `${tool.errors}!` }),
                jsx('span', { className: 'hss-mrow-meta hss-num', children: String(tool.calls) })
              ]
            },
            tool.name
          )
        })
      default:
        return null
    }
  }

  const group = key => {
    const list = rows[key]
    const limit = activeFilter === 'all' && !needle ? ALL_PREVIEW_ROWS : list.length
    const hidden = list.length - limit

    return jsxs(
      'div',
      {
        className: 'hss-mat-group',
        children: [
          activeFilter === 'all' &&
            jsxs('div', {
              className: 'hss-subhead',
              children: [
                jsx('span', { children: labels[key] }),
                hidden > 0 &&
                  jsx('button', {
                    className: 'hss-see-all',
                    onClick: () => setFilter(key),
                    type: 'button',
                    children: `${t('seeAll')} (${list.length})`
                  })
              ]
            }),
          renderRows(key, limit)
        ]
      },
      key
    )
  }

  const hint = data.pythonOffline &&
    jsxs('div', {
      className: 'hss-hint',
      role: 'note',
      children: [
        jsx(Codicon, { className: 'hss-hint-icon', name: 'info', size: '0.875rem' }),
        jsx('div', { className: 'hss-hint-text', children: jsx('p', { children: t('pythonHint') }) })
      ]
    })

  return jsxs('section', {
    'aria-label': t('materials'),
    className: 'hss-section',
    children: [
      jsxs('div', {
        className: 'hss-section-head',
        children: [
          jsxs('span', {
            className: 'hss-section-lead',
            children: [
              jsx('span', { children: t('materials') }),
              total > 0 && jsx('span', { className: 'hss-count-pill hss-num', children: String(total) })
            ]
          }),
          jsxs('span', {
            className: 'hss-section-actions',
            children: [
              clearControls,
              total > 0 &&
                clearState === 'idle' &&
                jsx(IconButton, {
                  active: searchOpen,
                  label: t('searchPlaceholder'),
                  onClick: toggleSearch,
                  children: jsx(Codicon, { name: 'search', size: '0.875rem' })
                })
            ]
          })
        ]
      }),
      total === 0
        ? jsx('div', {
            className: 'hss-card',
            children: jsx('p', {
              className: 'hss-muted',
              children: clearState === 'cleared' ? t('clearedMaterials') : data.materialsReady ? t('emptyFresh') : t('loading')
            })
          })
        : jsxs('div', {
            className: 'hss-stack',
            children: [
              jsx('div', {
                'aria-label': t('materials'),
                className: 'hss-chips',
                role: 'group',
                children: ['all', ...present].map(key =>
                  jsxs(
                    'button',
                    {
                      'aria-pressed': activeFilter === key,
                      className: 'hss-chip',
                      onClick: () => setFilter(key),
                      type: 'button',
                      children: [
                        key === 'all' ? t('all') : labels[key],
                        key !== 'all' && jsx('span', { className: 'hss-chip-count hss-num', children: String(totals[key]) })
                      ]
                    },
                    key
                  )
                )
              }),
              (searchOpen || query.length > 0) &&
                jsx('input', {
                  'aria-label': t('searchPlaceholder'),
                  className: 'hss-search',
                  onChange: event => setQuery(event.target.value),
                  placeholder: t('searchPlaceholder'),
                  ref: searchRef,
                  type: 'search',
                  value: query
                }),
              jsx('div', {
                className: 'hss-card',
                children: shown.length === 0 ? jsx('p', { className: 'hss-muted', children: t('emptyFiltered') }) : shown.map(group)
              })
            ]
          }),
      hint
    ]
  })
}

// ── statusbar pill ───────────────────────────────────────────────────────────────────────────

function StatusPill() {
  const t = useT()
  const usage = useValue(S.focusedUsage())
  const busy = Boolean(useValue(S.busy()))
  const { runtimeId, storedId } = useFocus()
  const owner = useValue(S.focusedSessionOwner())
  const gatewayProfile = str(useValue(S.gatewayProfile()))
  const activeConnectionId = useValue(S.connectionId())
  const clearKey = `${routeKey(routeFor(owner, gatewayProfile, activeConnectionId))}:${storedId || runtimeId || ''}`
  const ctx = pluginCtx

  // Shares the panel's query key, so the pill and the panel never fetch twice.
  const materialsQuery = useQuery({
    enabled: Boolean(ctx && (runtimeId || storedId)),
    queryFn: () => fetchMaterials(ctx, runtimeId, storedId, clearKey),
    queryKey: [QK, 'materials', runtimeId || '', storedId || ''],
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 3000
  })

  const cache = (materialsQuery.data && materialsQuery.data.cache) || EMPTY_CACHE
  const percent = usage && positive(usage.context_max) ? clampPct(num(usage.context_percent) || (num(usage.context_used) / usage.context_max) * 100) : null
  const rounded = percent === null ? null : Math.round(percent)
  const alert = computeAlert(t, percent, cache)
  const tone = alert ? alert.tone : undefined
  const hitPct =
    numOrNull(usage && usage.cache_hit_pct) ??
    (cache.summary.apiCalls > 0 && cache.summary.cacheHitPct !== null ? cache.summary.cacheHitPct : null)
  const hit = hitPct === null ? null : Math.round(hitPct)
  const base = rounded === null ? t('openStatusPanel') : `${t('contextPill', rounded)} · ${t('openStatusPanel')}`
  const label = alert ? `${alert.reason} — ${base}` : base

  return jsx(Tip, {
    label,
    children: jsxs('button', {
      'aria-label': label,
      className: 'hss-pill',
      'data-tone': tone,
      onClick: () => openPanel(),
      type: 'button',
      children: [
        jsx('span', { 'aria-hidden': true, className: 'hss-pill-dot', 'data-live': busy ? 'true' : undefined }),
        jsx(Codicon, { name: alert ? 'warning' : 'pulse', size: '0.75rem' }),
        rounded !== null &&
          jsx('span', { className: 'hss-num', children: `CTX ${usage.context_estimated ? '~' : ''}${rounded}%${hit !== null ? ` · ${hit}%` : ''}` })
      ]
    })
  })
}

// ── scoped styles ────────────────────────────────────────────────────────────────────────────

const CSS = `
.hss-root{
  --hss-inset:.75rem;
  --hss-row-h:calc(2.25rem - 2 * var(--portal-row-trim, 0px));
  --hss-ink:var(--portal-text-primary, var(--ui-text-primary));
  --hss-ink-2:var(--portal-text-secondary, var(--ui-text-secondary));
  --hss-ink-3:var(--portal-text-tertiary, var(--ui-text-tertiary));
  --hss-ink-label:var(--portal-text-quaternary, var(--ui-text-secondary));
  --hss-card-bg:var(--portal-surface-card, var(--ui-bg-elevated));
  --hss-card-radius:var(--portal-radius-settings-card, 15px);
  --hss-control-bg:var(--portal-surface-control, color-mix(in srgb, var(--ui-text-primary) 7%, transparent));
  --hss-hover:var(--portal-surface-row-hover, color-mix(in srgb, var(--ui-text-primary) 6%, transparent));
  --hss-track:var(--portal-stroke-hairline, color-mix(in srgb, var(--ui-text-primary) 10%, transparent));
  --hss-brand-bg:var(--portal-surface-brand, var(--ui-accent));
  --hss-brand-ink:var(--portal-text-brand, var(--ui-blue, var(--ui-accent)));
  --hss-brand-soft:var(--portal-surface-brand-card, color-mix(in srgb, var(--ui-blue, var(--ui-accent)) 14%, transparent));
  --hss-ok:var(--portal-status-online, var(--ui-green));
  --hss-warn:var(--portal-status-attention, var(--ui-status-warning, var(--ui-yellow)));
  --hss-danger:var(--portal-text-danger, var(--ui-red));
  --hss-fs-body:var(--portal-type-body-size, .8125rem);
  --hss-fs-label:var(--portal-type-compact-size, .75rem);
  --hss-fs-meta:var(--portal-type-meta-size, .75rem);
  --hss-weight-body:var(--portal-weight-regular, 500);
  --hss-weight-med:var(--portal-weight-medium, 600);
  --hss-radius-control:var(--portal-radius-control, .375rem);
  --hss-radius-round:var(--portal-radius-round, 999px);
  --hss-dur:var(--portal-motion-fast, 120ms);
  --hss-ease:var(--portal-ease, ease);
  --hss-font-display:var(--portal-font-display, inherit);
  --hss-font-body:var(--portal-font-body, inherit);
  --hss-font-signal:var(--portal-font-signal, ui-monospace, SFMono-Regular, Menlo, monospace);
  --hss-font-mono:var(--portal-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  display:flex;position:relative;height:100%;min-width:0;min-height:0;flex-direction:column;gap:1.5rem;
  overflow-x:clip;overflow-y:auto;padding:1.25rem calc(.75rem + var(--hss-inset)) 1.5rem;
  color:var(--hss-ink);font-family:var(--hss-font-body);font-size:var(--hss-fs-body);line-height:1.35;scrollbar-width:thin;
}
.hss-root *,.hss-root *::before,.hss-root *::after{box-sizing:border-box}
:where(.hss-root button,.hss-pill){min-width:0;border:0;background:transparent;color:inherit;font:inherit;text-align:start;cursor:pointer}
.hss-root button:disabled{cursor:default;opacity:.45}
.hss-root button:focus-visible,.hss-root input:focus-visible,.hss-root [tabindex]:focus-visible,.hss-pill:focus-visible{
  outline:var(--portal-focus-ring-width, 1px) solid var(--portal-text-brand, var(--ui-text-tertiary));outline-offset:var(--portal-focus-ring-offset, 1px)}
.hss-truncate{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hss-num{font-variant-numeric:tabular-nums}
.hss-mono{font-family:var(--hss-font-mono)}
.hss-stack{display:flex;min-width:0;flex-direction:column;gap:.75rem}
.hss-header-block{display:flex;min-width:0;flex-direction:column;gap:.375rem}
.hss-header{display:flex;min-width:0;align-items:center;gap:.5rem}
.hss-title{min-width:0;flex:1;margin:0;color:var(--hss-ink);font-family:var(--hss-font-display);font-size:.9375rem;font-weight:var(--hss-weight-med);line-height:1.25}
.hss-status{display:inline-flex;flex-shrink:0;align-items:center;gap:.375rem;color:var(--hss-ink-2);font-size:var(--hss-fs-label)}
.hss-status-dot,.hss-pill-dot{width:.375rem;height:.375rem;flex-shrink:0;border-radius:var(--hss-radius-round);background:var(--hss-ink-3)}
.hss-status-dot[data-status='ready']{background:var(--hss-ok)}
.hss-status-dot[data-status='working'],.hss-pill-dot[data-live='true']{background:var(--hss-brand-bg);animation:hss-pulse 1.2s ease-in-out infinite}
.hss-status-dot[data-status='thinking']{animation:hss-fade 1.6s ease-in-out infinite}
.hss-status-dot[data-status='offline']{background:var(--hss-danger);opacity:.6}
.hss-pill-dot:not([data-live]){display:none}
@keyframes hss-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.45;transform:scale(.8)}}
@keyframes hss-fade{0%,100%{opacity:.9}50%{opacity:.25}}
.hss-meta-line{display:flex;min-width:0;flex-wrap:wrap;align-items:center;gap:.375rem;margin:0;color:var(--hss-ink-3);font-size:var(--hss-fs-meta);line-height:1.4}
.hss-meta-sep{opacity:.5}
.hss-meta-tag{display:inline-flex;align-items:center;padding:.0625rem .375rem;border-radius:var(--hss-radius-round);background:var(--hss-control-bg);color:var(--hss-ink-2);font-family:var(--hss-font-signal);font-size:.6875rem;line-height:1.3}
.hss-icon-btn{display:inline-flex;width:1.625rem;height:1.625rem;flex-shrink:0;align-items:center;justify-content:center;border-radius:var(--hss-radius-control);color:var(--hss-ink-3);transition:background var(--hss-dur) var(--hss-ease),color var(--hss-dur) var(--hss-ease)}
.hss-icon-btn:hover:not(:disabled),.hss-icon-btn[aria-pressed='true']{background:var(--hss-hover);color:var(--hss-ink)}
.hss-section{display:flex;min-width:0;flex-direction:column;gap:.5rem}
.hss-section-head{display:flex;min-width:0;align-items:center;justify-content:space-between;gap:.5rem;margin:0;padding:.125rem 0;color:var(--hss-ink-label);font-size:var(--hss-fs-label);line-height:1.25}
.hss-section-lead{display:inline-flex;min-width:0;align-items:center;gap:.5rem}
.hss-section-actions{display:inline-flex;flex-shrink:0;align-items:center;gap:.25rem}
.hss-confirm{display:inline-flex;align-items:center;gap:.25rem}
.hss-confirm-btn{display:inline-flex;height:1.5rem;align-items:center;padding:0 .5rem;border-radius:var(--hss-radius-round);background:var(--hss-control-bg);color:var(--hss-ink-2);font-size:var(--hss-fs-meta);font-weight:var(--hss-weight-med);line-height:1;white-space:nowrap;transition:background var(--hss-dur) var(--hss-ease),color var(--hss-dur) var(--hss-ease)}
.hss-confirm-btn:hover:not(:disabled){background:var(--hss-hover);color:var(--hss-ink)}
.hss-confirm-btn[data-tone='danger']{background:color-mix(in srgb, var(--hss-danger) 14%, transparent);color:var(--hss-danger)}
.hss-confirm-btn[data-tone='danger']:hover:not(:disabled){background:color-mix(in srgb, var(--hss-danger) 22%, transparent);color:var(--hss-danger)}
.hss-clear-feedback{display:inline-flex;align-items:center;gap:.25rem;color:var(--hss-ok);font-size:var(--hss-fs-meta)}
.hss-count-pill{display:inline-flex;align-items:center;padding:.0625rem .4375rem;border-radius:var(--hss-radius-round);background:var(--hss-brand-soft);color:var(--hss-brand-ink);font-family:var(--hss-font-signal);font-size:var(--hss-fs-meta);font-weight:400;line-height:1.25}
.hss-card{display:flex;min-width:0;flex-direction:column;margin-inline:calc(-1 * var(--hss-inset));padding:.375rem var(--hss-inset);overflow:clip;border-radius:var(--hss-card-radius);background:var(--hss-card-bg)}
.hss-card-pad{padding:.875rem var(--hss-inset);gap:.75rem}
.hss-muted{margin:0;padding:.375rem 0;color:var(--hss-ink-3);font-size:var(--hss-fs-body);line-height:1.45}
.hss-context-hero{display:flex;align-items:baseline;justify-content:space-between;gap:.625rem}
.hss-context-figure{display:inline-flex;min-width:0;align-items:baseline;gap:.75rem}
.hss-context-pct{color:var(--hss-ink);font-family:var(--hss-font-display);font-size:1.5rem;font-weight:var(--hss-weight-med);letter-spacing:-.02em;line-height:1.05}
.hss-context-ratio{color:var(--hss-ink-3);font-family:var(--hss-font-signal);font-size:var(--hss-fs-meta)}
.hss-disclosure-btn{display:inline-flex;flex-shrink:0;align-items:center;gap:.25rem;padding:.25rem .5rem;margin-inline-end:-.5rem;border-radius:var(--hss-radius-control);color:var(--hss-ink-2);font-size:var(--hss-fs-meta);transition:background var(--hss-dur) var(--hss-ease),color var(--hss-dur) var(--hss-ease)}
.hss-disclosure-btn:hover{background:var(--hss-hover);color:var(--hss-ink)}
.hss-sharebar{position:relative;display:flex;width:100%;height:.5rem;gap:2px;overflow:visible;border-radius:var(--hss-radius-round);background:var(--hss-track)}
.hss-seg{height:100%;min-width:3px;padding:0;border-radius:1px;background:var(--hss-seg, var(--hss-ink-3));transition:opacity var(--hss-dur) var(--hss-ease)}
.hss-seg:first-of-type{border-start-start-radius:var(--hss-radius-round);border-end-start-radius:var(--hss-radius-round)}
.hss-seg:last-of-type{border-start-end-radius:var(--hss-radius-round);border-end-end-radius:var(--hss-radius-round)}
.hss-context[data-active] .hss-seg:not([data-active]){opacity:.28}
.hss-seg[data-cat='system'],.hss-seg[data-cat='system_prompt'],.hss-dot[data-cat='system'],.hss-dot[data-cat='system_prompt']{--hss-seg:var(--context-usage-system)}
.hss-seg[data-cat='tools'],.hss-seg[data-cat='tool_definitions'],.hss-dot[data-cat='tools'],.hss-dot[data-cat='tool_definitions']{--hss-seg:var(--context-usage-tools)}
.hss-seg[data-cat='subagents'],.hss-seg[data-cat='subagent_definitions'],.hss-dot[data-cat='subagents'],.hss-dot[data-cat='subagent_definitions']{--hss-seg:var(--context-usage-subagents)}
.hss-seg[data-cat='rules'],.hss-dot[data-cat='rules']{--hss-seg:var(--context-usage-rules)}
.hss-seg[data-cat='skills'],.hss-dot[data-cat='skills']{--hss-seg:var(--context-usage-skills)}
.hss-seg[data-cat='mcp'],.hss-dot[data-cat='mcp']{--hss-seg:var(--context-usage-mcp)}
.hss-seg[data-cat='memory'],.hss-dot[data-cat='memory']{--hss-seg:var(--context-usage-memory)}
.hss-seg[data-cat='conversation'],.hss-dot[data-cat='conversation']{--hss-seg:var(--context-usage-conversation)}
.hss-context-foot{display:flex;flex-wrap:wrap;align-items:center;gap:.375rem .5rem;margin:0;color:var(--hss-ink-3);font-family:var(--hss-font-signal);font-size:var(--hss-fs-meta)}
.hss-context-details{display:flex;flex-direction:column;gap:.875rem;padding-top:.375rem}
.hss-ledger{display:flex;flex-direction:column;gap:.125rem}
.hss-group-label{margin:.375rem 0 .125rem;color:var(--hss-ink-3);font-size:var(--hss-fs-meta)}
.hss-group-label:first-child{margin-top:0}
.hss-row-wrap,.hss-row-host{display:flex;flex-direction:column}
.hss-row{display:grid;width:calc(100% + 2 * var(--hss-inset));min-height:2rem;grid-template-columns:.5rem minmax(0,1fr) auto auto .875rem;align-items:center;gap:.5rem;margin-inline:calc(-1 * var(--hss-inset));padding:.25rem var(--hss-inset);color:var(--hss-ink);font-size:var(--hss-fs-meta);transition:background var(--hss-dur) var(--hss-ease),opacity var(--hss-dur) var(--hss-ease)}
.hss-row:hover,.hss-row[data-active]{background:var(--hss-hover)}
.hss-context[data-active] .hss-row:not([data-active]){opacity:.45}
.hss-dot{width:.4375rem;height:.4375rem;border-radius:var(--hss-radius-round);background:var(--hss-seg, var(--hss-ink-3))}
.hss-tokens{color:var(--hss-ink-2);font-family:var(--hss-font-signal);text-align:end}
.hss-pct{min-width:2.25rem;color:var(--hss-ink-3);font-family:var(--hss-font-signal);text-align:end}
.hss-expand{display:inline-flex;align-items:center;justify-content:center;color:var(--hss-ink-3)}
.hss-files-detail{display:flex;flex-direction:column;gap:.25rem;margin:.125rem 0 .375rem;padding:.125rem 0 .125rem 1.25rem;list-style:none;color:var(--hss-ink-2);font-size:var(--hss-fs-meta)}
.hss-file-line{display:flex;min-width:0;align-items:center;justify-content:space-between;gap:.5rem}
.hss-files-detail li[data-loaded='false']{opacity:.5}
.hss-telemetry{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:.75rem .625rem;margin:0;padding-top:.25rem}
.hss-metric{display:flex;min-width:0;flex-direction:column;gap:.125rem}
.hss-metric dt{color:var(--hss-ink-3);font-size:.6875rem}
.hss-metric dd{margin:0;color:var(--hss-ink);font-family:var(--hss-font-signal);font-size:var(--hss-fs-meta);font-weight:var(--hss-weight-med)}
.hss-chips{display:flex;flex-wrap:wrap;gap:.3125rem}
.hss-chip{display:inline-flex;align-items:center;gap:.25rem;padding:.1875rem .625rem;border-radius:var(--hss-radius-round);background:var(--hss-control-bg);color:var(--hss-ink-2);font-size:var(--hss-fs-meta);font-weight:var(--hss-weight-med);line-height:1.35;transition:background var(--hss-dur) var(--hss-ease),color var(--hss-dur) var(--hss-ease)}
.hss-chip:hover{background:var(--hss-hover);color:var(--hss-ink)}
.hss-chip[aria-pressed='true']{background:var(--hss-brand-soft);color:var(--hss-brand-ink)}
.hss-chip-count{font-family:var(--hss-font-signal);font-weight:400;opacity:.78}
.hss-search{width:100%;height:2rem;padding:0 .75rem;border:0;border-radius:var(--hss-radius-round);background:var(--hss-card-bg);color:var(--hss-ink);font:inherit;font-size:var(--hss-fs-meta)}
.hss-search::placeholder{color:var(--hss-ink-3)}
.hss-mat-group{display:flex;min-width:0;flex-direction:column}
.hss-mat-group + .hss-mat-group{margin-top:.625rem}
.hss-subhead{display:flex;align-items:center;justify-content:space-between;gap:.5rem;margin:0;padding:.25rem 0;color:var(--hss-ink-3);font-size:var(--hss-fs-meta)}
.hss-see-all{padding:.125rem .375rem;margin-inline-end:-.375rem;border-radius:var(--hss-radius-control);color:var(--hss-ink-3);font-size:var(--hss-fs-meta);transition:color var(--hss-dur) var(--hss-ease)}
.hss-see-all:hover{color:var(--hss-ink)}
.hss-mrow{display:flex;width:calc(100% + 2 * var(--hss-inset));min-width:0;min-height:var(--hss-row-h);align-items:center;gap:.625rem;margin-inline:calc(-1 * var(--hss-inset));padding:0 var(--hss-inset);color:var(--hss-ink);font-size:var(--hss-fs-body);font-weight:var(--hss-weight-body);transition:background var(--hss-dur) var(--hss-ease)}
.hss-mrow:hover{background:var(--hss-hover)}
.hss-mrow[data-static]{cursor:default}
.hss-mrow-icon{flex-shrink:0;color:var(--hss-ink-3)}
.hss-mrow-title{min-width:0;flex:1}
.hss-mrow-meta{flex-shrink:0;margin-inline-start:auto;color:var(--hss-ink-3);font-family:var(--hss-font-signal);font-size:var(--hss-fs-meta);font-weight:400;white-space:nowrap}
.hss-mrow-meta[data-op='created']{color:var(--hss-ok)}
.hss-mrow-meta[data-op='edited']{color:var(--hss-brand-ink)}
.hss-flag{flex-shrink:0;color:var(--hss-danger);font-family:var(--hss-font-signal);font-size:var(--hss-fs-meta)}
.hss-tool-track{width:3rem;height:.25rem;flex-shrink:0;overflow:hidden;border-radius:var(--hss-radius-round);background:var(--hss-track)}
.hss-tool-track > span{display:block;height:100%;border-radius:var(--hss-radius-round);background:var(--hss-ink-3)}
.hss-metric[data-tone='warn'] dd{color:var(--hss-warn)}
.hss-alert-chip{display:flex;align-items:center;gap:.375rem;margin:0;padding:.3125rem .625rem;border-radius:var(--hss-radius-round);background:color-mix(in srgb, var(--hss-warn) 14%, transparent);color:var(--hss-warn);font-size:var(--hss-fs-meta);line-height:1.3}
.hss-schema-row{position:relative;display:grid;grid-template-columns:minmax(0,1fr) auto auto 2.25rem;align-items:center;gap:.5rem;padding:.25rem 0 .5rem;color:var(--hss-ink);font-size:var(--hss-fs-meta)}
.hss-schema-row[data-heavy]{color:var(--hss-warn)}
.hss-schema-track{display:block;height:.25rem;overflow:hidden;border-radius:var(--hss-radius-round);background:var(--hss-track)}
.hss-schema-row .hss-schema-track{position:absolute;inset-inline:0;bottom:.125rem}
.hss-schema-track > span{display:block;height:100%;border-radius:var(--hss-radius-round);background:var(--hss-brand-ink)}
.hss-schema-row[data-heavy] .hss-schema-track > span{background:var(--hss-warn)}
.hss-cache-actions{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.5rem}
.hss-confirm-btn .hss-mrow-icon{margin-inline-end:.25rem}
.hss-confirm-btn{gap:.3125rem}
.hss-call-row{display:grid;grid-template-columns:2rem minmax(2rem,1fr) 2.25rem minmax(0,auto) 3rem;align-items:center;gap:.5rem;min-height:1.5rem;color:var(--hss-ink-2);font-size:var(--hss-fs-meta)}
.hss-call-n{color:var(--hss-ink-3);font-family:var(--hss-font-signal)}
.hss-call-bar[data-drop] > span{background:var(--hss-warn)}
.hss-call-tag{color:var(--hss-warn);font-size:.6875rem}
.hss-badge{flex-shrink:0;padding:.0625rem .375rem;border-radius:var(--hss-radius-round);background:color-mix(in srgb, var(--hss-warn) 16%, transparent);color:var(--hss-warn);font-size:.6875rem;line-height:1.3}
.hss-hint{display:flex;gap:.5rem;margin-inline:calc(-1 * var(--hss-inset));padding:.625rem var(--hss-inset);border-radius:var(--hss-card-radius);background:var(--hss-control-bg);color:var(--hss-ink-3);font-size:var(--hss-fs-meta);line-height:1.45}
.hss-hint p{margin:0}
.hss-hint-icon{flex-shrink:0;margin-top:.0625rem}
.hss-hint-title{color:var(--hss-ink-2);font-weight:var(--hss-weight-med)}
.hss-pill{display:inline-flex;height:1.25rem;align-items:center;gap:.3125rem;padding:0 .375rem;border-radius:var(--portal-radius-round, 999px);color:var(--portal-text-tertiary, var(--ui-text-tertiary));font-family:var(--portal-font-signal, inherit);font-size:.6875rem;line-height:1;transition:background var(--portal-motion-fast, 120ms) ease,color var(--portal-motion-fast, 120ms) ease}
.hss-pill:hover{background:var(--portal-surface-row-hover, color-mix(in srgb, var(--ui-text-primary) 6%, transparent));color:var(--portal-text-primary, var(--ui-text-primary))}
.hss-pill[data-tone='warn']{color:var(--portal-status-attention, var(--ui-status-warning, var(--ui-yellow)))}
.hss-pill[data-tone='danger']{color:var(--portal-text-danger, var(--ui-red))}
.hss-pill .hss-pill-dot{width:.3125rem;height:.3125rem;border-radius:999px;background:var(--portal-surface-brand, var(--ui-accent))}
@media (prefers-reduced-motion: reduce){
  .hss-root *,.hss-root *::before,.hss-root *::after,.hss-pill,.hss-pill *{transition:none !important;animation:none !important}
}
`

function injectStyles(ctx) {
  if (typeof document === 'undefined') {
    return
  }

  const stale = document.getElementById(STYLE_ID)

  if (stale) {
    stale.remove()
  }

  const style = document.createElement('style')

  style.id = STYLE_ID
  style.textContent = CSS
  document.head.append(style)
  ctx.onDispose(() => style.remove())
}

// ── chrome contributions (titlebar tool, palette, keybind, statusbar) ────────────────────────

function registerChrome(ctx) {
  let disposeTool = null
  let disposeCommands = null

  const tool = () => {
    if (disposeTool) {
      disposeTool()
    }

    disposeTool = ctx.register({
      id: 'titlebar-tool',
      area: 'titleBar.tools.right',
      data: {
        id: 'session-status-tool',
        actionId: ACTION_ID,
        active: $open.get(),
        icon: jsx(Codicon, { name: 'pulse', size: '0.875rem' }),
        label: ctx.i18n.t('togglePanel'),
        onSelect: () => togglePanel()
      }
    })
  }

  const commands = () => {
    if (disposeCommands) {
      disposeCommands()
    }

    disposeCommands = ctx.registerMany([
      {
        id: 'palette',
        area: PALETTE_AREA,
        data: {
          id: ACTION_ID,
          action: ACTION_ID,
          keywords: ['status', 'context', 'materials', 'tokens', 'session'],
          label: ctx.i18n.t('togglePanel'),
          run: () => togglePanel()
        }
      },
      {
        id: 'keybind',
        area: KEYBINDS_AREA,
        data: {
          id: ACTION_ID,
          category: 'view',
          defaults: ['mod+shift+y'],
          label: ctx.i18n.t('togglePanel'),
          run: () => togglePanel()
        }
      }
    ])
  }

  tool()
  commands()

  ctx.register({
    id: 'statusbar-pill',
    area: STATUSBAR_AREAS && STATUSBAR_AREAS.right ? STATUSBAR_AREAS.right : 'statusBar.right',
    order: 40,
    render: () => jsx(StatusPill, {})
  })

  // The titlebar tool mirrors the open state; labels follow the active locale.
  const unlisten = $open.listen(() => tool())

  ctx.onDispose(unlisten)

  if (ctx.i18n && typeof ctx.i18n.onLocaleChange === 'function') {
    ctx.i18n.onLocaleChange(() => {
      tool()
      commands()
    })
  }

  ctx.onDispose(() => {
    if (disposeTool) {
      disposeTool()
    }

    if (disposeCommands) {
      disposeCommands()
    }
  })
}

// ── plugin ───────────────────────────────────────────────────────────────────────────────────

/** The plugin's default export (a `HermesPlugin`). */
const HermesPlugin = {
  id: PLUGIN_ID,
  name: 'Session Status',
  description: 'Right-rail panel showing live context breakdown and touched conversation materials.',
  defaultEnabled: true,
  register(ctx) {
    pluginCtx = ctx
    ctx.i18n.register(LOCALES)
    injectStyles(ctx)
    registerChrome(ctx)

    for (const type of ['tool.complete', 'message.complete', 'subagent.complete', 'background.complete']) {
      ctx.onEvent(type, event => scheduleRefresh(event && event.session_id))
    }

    ctx.onDispose(() => {
      if (cancelPending) {
        cancelPending()
      }

      cancelPending = null
      pendingIds = null
      pendingSince = 0
      hidePanel()

      if (queryClient) {
        queryClient.removeQueries({ predicate: query => Array.isArray(query.queryKey) && query.queryKey[0] === QK })
      }

      if (pluginCtx === ctx) {
        pluginCtx = null
      }
    })
  }
}

export default HermesPlugin
