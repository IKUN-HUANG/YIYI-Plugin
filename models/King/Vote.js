/**
 * @file Vote模块：猫萌「英雄投票实时榜单」的两份静态 JSON 取数与卡片视图。
 *
 * 数据侧不需要登录、不需要签名，只有两份文件：
 *   - `snapshot-v2.json`   综合票数，`status` 取 `live` / `final` / `pending`
 *   - `upgrade-share.json` 升级票 / 保留票，用来算「升级票占比」
 * 站点自己 60 秒采一次，这里跟着它的节奏缓存 60 秒 —— 连着按指令不该打两遍请求，
 * 但也不能缓存太久：榜单每分钟都在变，用户看图就是为了看当下的票数。
 *
 * `pending` 是「还没开投」：`rows` 是空数组，此时不出榜、只回一句话。
 *
 * @module models/King/Vote
 */
import { withTimeout } from '#yiyi.utils'
import { kingReply, kingFail, kingGuard, kingLog } from './Say.js'
import { renderKing, logoUri } from './Card.js'

/** 两份数据都在这个目录下（站点版本号写进目录名，换届就得改这一行） */
const BASE_URL = 'https://maomeng123.com/assets/dec-hero-votes-20261208'
const SNAPSHOT_URL = `${BASE_URL}/snapshot-v2.json`
const SHARE_URL = `${BASE_URL}/upgrade-share.json`

/** 投票截止（站点 `<time datetime>` 的原文）：过了这一刻票数不再动，卡片上要说清楚 */
const DEADLINE_MS = Date.parse('2026-12-14T23:59:59+08:00')
const TZ = 'Asia/Shanghai'

/** 与站点同频：它 60 秒采一次，缓存更短没意义、更长看到的就是旧票数 */
const CACHE_TTL_MS = 60 * 1000
const FETCH_TIMEOUT_MS = 8000
/** 「距上一名」不满一万时站点给的是 `<1万`，这里照抄，不四舍五入成 0 万 */
const GAP_WAN_UNIT = 10000

/**
 * 12 位候选英雄：`[id, 名字, 大图哈希]`。
 * id 是两份 JSON 里的 `id` 字段；大图哈希来自 `board.js` 的 `largePortrait`，
 * 站点把头像放在 `/assets/camp-avatar-thumbs/<哈希>.jpg`，哈希里带不了映射关系，只能照抄。
 */
const LINEUP = [
  ['gaojianli', '高渐离', '7f62a70bd20504926582c29f13edce70582e0218681056aa5dff28373af9d5ee'],
  ['guiguzi', '鬼谷子', 'ce2626a2594af6de7c9759159a612367c506f1dde38de29a0fd3a3abc03bc7a6'],
  ['tachibana', '橘右京', '93c0270d30795f2e4d663ec712c287acf720522c88f7a2bac83fb1ef5b58f559'],
  ['kongkonger', '空空儿', 'b37488136b67d2984331ba1ae151f8ab3b1becb861e34546c5000c96253eace5'],
  ['laofuzi', '老夫子', '98b23c8512adc815d0e4ad430d64e0b98bb9b076738602828f2ce333c45f363c'],
  ['mengtian', '蒙恬', '604e31d625a5b045a6fca0d13337fa995154f02491ff858821e7a18046fa4d7e'],
  ['mengqi', '梦奇', '4997515c526bb987e2e28a86eb0d00a152688d21904ee8a1a18eda78e2d9b118'],
  ['pangu', '盘古', 'd5b3f02f189fdd46e4ed2a8e2441f045a12322f4c751a8eaed850e43caa84eb5'],
  ['taiyi', '太乙真人', '282832c568ed6bb22bbda51cb7aa06b26192126e24a041bcd66ea5bf75d9582c'],
  ['yalian', '亚连', 'aad50c7eb3fff74341f1b799695ff16c8f3213567032908a2c54da385475404b'],
  ['yunzhongjun', '云中君', '658bc104856f38527a218483235cec92d80a72977663627472e0261b189b86cf'],
  ['zhouyu', '周瑜', '97767d8a46a52dc13602891ed5ea22ed2b1bb99582040cb961dc70d1822df655']
].map(([id, name, hash]) => ({
  id,
  name,
  /** 表格里的小头像：站点自己用的就是这张 28px webp */
  face: `${BASE_URL}/portraits/${id}.webp`,
  /** 榜首大图 */
  large: `https://maomeng123.com/assets/camp-avatar-thumbs/${hash}.jpg`
}))

const BY_ID = new Map(LINEUP.map(hero => [hero.id, hero]))

/** 名字表只用来兜底：将来站点加了新英雄，宁可显示 id 也别把整张榜弄没 */
const nameOf = id => BY_ID.get(id)?.name || id

const log = kingLog

/** 模块级缓存：两份 JSON 一起取、一起过期，避免一张卡上新旧两个时间戳打架 */
let cache = { at: 0, board: null }

/**
 * 站点允许 `votes` 写成 `"123.4万"` 这种人类可读的字符串（`board.js` 的 `readVotes` 会换算）。
 *
 * @param {number|string} value 原始票数
 * @returns {{count: number, approx: boolean}} 票数与「是否近似值」
 */
function readVotes (value) {
  if (typeof value === 'number' && Number.isFinite(value)) return { count: value, approx: false }
  const text = String(value ?? '').trim()
  const matched = /^([\d.]+)\s*万$/.exec(text)
  if (matched) return { count: Math.round(Number(matched[1]) * 10000), approx: true }
  const plain = Number(text.replace(/,/g, ''))
  return Number.isFinite(plain) ? { count: plain, approx: false } : { count: 0, approx: false }
}

/**
 * 取一份 JSON：超时、非 200、不是 JSON 都往上抛，由调用方统一回人话。
 *
 * @param {string} url 地址
 * @returns {Promise<any>} 解析后的 JSON
 */
function fetchJson (url) {
  return withTimeout(async signal => {
    const res = await fetch(url, {
      signal,
      headers: { 'user-agent': 'Mozilla/5.0 (YIYI-Plugin King Vote)', accept: 'application/json' }
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res.json()
  }, FETCH_TIMEOUT_MS, '投票数据请求')
}

/**
 * 拉（或复用缓存里的）整张榜：综合票数与升级票一次取齐。
 *
 * @param {boolean} [force=false] 忽略缓存
 * @returns {Promise<object>} `{ status, updatedAt, rows }`，`rows` 已按综合票数降序
 */
async function loadBoard (force = false) {
  if (!force && cache.board && Date.now() - cache.at < CACHE_TTL_MS) return cache.board

  const [snapshot, share] = await Promise.all([fetchJson(SNAPSHOT_URL), fetchJson(SHARE_URL)])
  const status = String(snapshot?.status || 'live')
  const votes = new Map((snapshot?.rows || []).map(row => [row.id, readVotes(row.votes)]))
  const shares = new Map((share?.rows || []).map(row => [row.id, {
    upgrade: readVotes(row.upgradeVotes).count,
    keep: readVotes(row.keepVotes).count
  }]))

  const rows = LINEUP.map(({ id, name }) => {
    const voted = votes.get(id) || { count: 0, approx: false }
    const shared = shares.get(id) || { upgrade: 0, keep: 0 }
    const total = shared.upgrade + shared.keep
    return {
      id,
      name,
      votes: voted.count,
      approx: voted.approx,
      upgrade: shared.upgrade,
      keep: shared.keep,
      /** 升级票占比：站点保留一位小数、去掉 `.0` 再拼 `%`，这里算好一次，模板不写算术 */
      share: total ? Number(((shared.upgrade / total) * 100).toFixed(1)) : 0
    }
  })

  cache = { at: Date.now(), board: { status, updatedAt: snapshot?.updatedAt || '', rows } }
  return cache.board
}

/** 票数带千分位：3,728,401 比 3728401 好读，也比「372.8w」精确 */
const votesText = count => String(Math.max(0, Math.round(count))).replace(/\B(?=(\d{3})+(?!\d))/g, ',')

/** 占比固定一位小数：同一列里 `93%` 和 `97.1%` 混排时小数点会参差不齐，站点那种省略 `.0` 的写法在表格里反而难看 */
const shareText = share => `${share.toFixed(1)}%`

/**
 * 「距上一名」：站点不满一万写 `<1万`，其余按万取整。
 *
 * @param {number} gap 与前一名相差的票数
 * @returns {string} 展示文案；第一名为空串
 */
function gapText (gap) {
  if (!Number.isFinite(gap) || gap < 0) return ''
  if (gap < GAP_WAN_UNIT) return '<1万'
  return `${Math.floor(gap / GAP_WAN_UNIT)}万`
}

/** `2026-12-09T14:30:41+08:00` → `12月9日 14:30`：宿主时区不一定是东八区，固定按站点时区读 */
function updatedText (iso) {
  const at = Date.parse(iso)
  if (!Number.isFinite(at)) return ''
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: TZ, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false
  }).formatToParts(new Date(at))
  const pick = type => parts.find(part => part.type === type)?.value || ''
  return `${pick('month')}月${pick('day')}日 ${pick('hour')}:${pick('minute')}`
}

/** 截止倒计时：超过一天带天数，否则只剩小时；已截止给空串（由模板显示「投票已截止」） */
function leftText (now = Date.now()) {
  const left = DEADLINE_MS - now
  if (left <= 0) return ''
  const hours = Math.floor(left / 3600000)
  return hours >= 24 ? `还剩 ${Math.floor(hours / 24)} 天 ${hours % 24} 小时` : `还剩 ${hours} 小时`
}

/**
 * 把一行一行按某个指标排好、并补上名次与「距上一名」。
 *
 * 并列同票共享名次（站点也是这么排的）：第 1、2 名同票就都是第 1 名，下一名直接跳到第 3。
 *
 * @param {object[]} rows 原始行
 * @param {(row: object) => number} metric 排序指标（票数）
 * @returns {object[]} 带 `rank` / `gap` 的行
 */
function rankBy (rows, metric) {
  const sorted = [...rows].sort((a, b) => metric(b) - metric(a))
  const ranked = []
  let rank = 0

  sorted.forEach((row, index) => {
    const value = metric(row)
    const previous = index > 0 ? metric(sorted[index - 1]) : null
    if (previous === null || value !== previous) rank = index + 1

    ranked.push({
      ...row,
      value,
      rank,
      /** 并列同票时「距上一名」是 0，站点也不写 `<1万`，给一条横线更直白 */
      gap: previous === null ? '' : (value === previous ? '并列' : gapText(previous - value))
    })
  })

  return ranked
}

/**
 * 指令 `#王者英雄投票` / `#英雄投票` / `#重做投票`：同一张「英雄重做投票」实时榜，都按综合票数排。
 *
 * @param {object} e 云崽消息事件
 * @returns {Promise<boolean|void>} 发出去了给 true，被护栏拦下给 false
 */
export async function kingVote (e) {
  if (!(await kingGuard(e))) return false

  try {
    const board = await loadBoard()
    if (board.status === 'pending' || !board.rows.some(row => row.votes || row.upgrade)) {
      return kingReply(e, '猫萌那边还没开始统计票数，等开投了再来看')
    }

    const ranked = rankBy(board.rows, row => row.votes)
    const lead = ranked[0]
    const rest = ranked.slice(1)
    /** 「距第一」跟着榜首算：与榜首同票时写「并列」，其余是票差 */
    ranked.forEach(row => { row.topGap = row.value === lead.value ? '并列' : gapText(lead.value - row.value) })
    /** 榜首并列时站点不单独放大图：两张同样的第一摆一起没有意义，改成一行提示 */
    const tiedTop = rest.length > 0 && rest[0].value === lead.value

    const cellsOf = row => [
      { text: votesText(row.votes), cls: 'is-votes' },
      { text: shareText(row.share) },
      { text: row.gap || '—' },
      { text: row.topGap }
    ]

    await renderKing(e, 'Vote', {
      logoSrc: logoUri(),
      title: '英雄重做投票实时榜单',
      modeText: '按综合票数排序',
      statusText: board.status === 'final' ? '最终结果' : '实时票数',
      updatedText: updatedText(board.updatedAt),
      leftText: leftText(),
      closed: Date.now() >= DEADLINE_MS,
      cols: ['综合票数', '升级票占比', '距上一名', '距第一'],
      leader: tiedTop ? null : {
        name: lead.name,
        face: BY_ID.get(lead.id)?.large || '',
        valueText: votesText(lead.value),
        unit: '票',
        tag: '暂列第一',
        shareText: shareText(lead.share),
        /** 榜首的「距上一名」没有上一名，改成领先第二名的票差；只有一个人有票时也没得比 */
        gapText: rest.length ? `领先第二名 ${gapText(lead.value - rest[0].value)}` : '目前只统计到这一位'
      },
      /** 传给模板的必须是文案：模板只认非空，真值 `true` 会被当成字符串渲染出来 */
      tiedTop: tiedTop ? '当前票数并列第一，暂时没有单独的榜首' : '',
      rows: rest.map(row => ({
        rank: row.rank,
        name: row.name,
        face: BY_ID.get(row.id)?.face || '',
        cells: cellsOf(row),
        isThird: row.rank <= 3
      })),
      emptyText: '暂时没有票数',
      note: '数据来自猫萌投票页 maomeng123.com，每分钟更新一次'
    })
    return true
  } catch (error) {
    log.warn(`投票榜取数失败：${error?.message || error}`)
    return kingFail(e, error, '投票榜暂时取不到，稍后再试试')
  }
}
