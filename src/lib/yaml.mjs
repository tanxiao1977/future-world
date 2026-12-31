/**
 * 极简 YAML 子集解析器（零第三方依赖）。
 *
 * 只支持本项目配置实际使用的语法，遇到不支持的结构会**明确报错**而不是静默误解析：
 *   - `# 注释`（行首或行内，引号内的 # 不视为注释）
 *   - 缩进映射 `key: value`
 *   - 块序列缩进在父键之下：`key:\n  - item`
 *   - 序列项内联映射：`- id: x\n  weight: 1.0`
 *   - 行内数组 `[a, b, c]`（元素可带引号）
 *   - 标量：带引号字符串、整数、小数、true/false/null
 *
 * 刻意不支持：多行字符串、锚点/别名、`|`/`>` 块、复杂键、非缩进的块序列。
 */

function indentOf(text) {
  return /^[ \t]*/.exec(text)[0].replace(/\t/g, '  ').length
}

/** 去掉行内注释：仅在引号外且前面是空白（或行首）的 `#` 才算注释。 */
function stripComment(raw) {
  let out = ''
  let quote = null
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (quote) {
      out += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      out += ch
      continue
    }
    if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]))) break
    out += ch
  }
  return out
}

/** 按逗号切分行内数组，忽略引号内的逗号。 */
function splitInline(body) {
  const parts = []
  let cur = ''
  let quote = null
  for (const ch of body) {
    if (quote) {
      cur += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      cur += ch
      continue
    }
    if (ch === ',') {
      parts.push(cur)
      cur = ''
      continue
    }
    cur += ch
  }
  parts.push(cur)
  return parts.map((p) => p.trim()).filter((p) => p !== '')
}

const DOUBLE_QUOTE_ESCAPES = { '"': '"', '\\': '\\', '/': '/', n: '\n', t: '\t', r: '\r', '0': '\0' }

export function parseScalar(raw) {
  const s = raw.trim()
  if (s === '' || s === 'null' || s === '~') return null
  if (s === 'true') return true
  if (s === 'false') return false
  if (s.startsWith('[') && s.endsWith(']')) return splitInline(s.slice(1, -1)).map(parseScalar)
  // 双引号内处理转义（正则配置依赖 \\b 这类写法）；单引号按 YAML 规范不处理转义
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\(.)/g, (m, c) => DOUBLE_QUOTE_ESCAPES[c] ?? m)
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1)
  if (/^-?\d+$/.test(s)) return Number(s)
  if (/^-?\d*\.\d+$/.test(s)) return Number(s)
  return s
}

function fail(msg, line, lineNo) {
  throw new Error(`YAML 解析失败（第 ${lineNo} 行）: ${msg}\n  > ${line.trim()}`)
}

function parseMap(lines, start, indent) {
  const obj = {}
  let i = start
  while (i < lines.length) {
    const line = lines[i]
    const ind = indentOf(line.text)
    if (ind < indent) break
    if (ind > indent) fail('意外的缩进', line.text, line.no)
    const t = line.text.trim()
    if (t.startsWith('- ') || t === '-') break

    const m = /^([^:]+):\s*(.*)$/.exec(t)
    if (!m) fail('既不是 `key: value` 也不是序列项', line.text, line.no)
    const key = m[1].trim()
    const rest = m[2].trim()
    i += 1

    if (rest === '') {
      const next = lines[i]
      if (next && indentOf(next.text) > indent) {
        const [value, ni] = parseNode(lines, i, indentOf(next.text))
        obj[key] = value
        i = ni
      } else if (next && indentOf(next.text) === indent && next.text.trim().startsWith('- ')) {
        // 宽容处理：块序列与父键同缩进（合法 YAML，易手写）
        const [value, ni] = parseSeq(lines, i, indent)
        obj[key] = value
        i = ni
      } else {
        obj[key] = null
      }
    } else {
      obj[key] = parseScalar(rest)
    }
  }
  return [obj, i]
}

function parseSeq(lines, start, indent) {
  const arr = []
  let i = start
  while (i < lines.length) {
    const line = lines[i]
    const ind = indentOf(line.text)
    if (ind < indent) break
    if (ind > indent) fail('序列项缩进不一致', line.text, line.no)
    const t = line.text.trim()
    if (!(t.startsWith('- ') || t === '-')) break

    const rest = t === '-' ? '' : t.slice(2).trim()
    if (rest === '') {
      const next = lines[i + 1]
      if (next && indentOf(next.text) > indent) {
        const [value, ni] = parseNode(lines, i + 1, indentOf(next.text))
        arr.push(value)
        i = ni
      } else {
        arr.push(null)
        i += 1
      }
      continue
    }

    // 序列项内联映射：把 `- k: v` 还原成缩进映射后递归解析
    if (/^[^:]+:(\s|$)/.test(rest)) {
      const virtualIndent = indent + 2
      const copy = lines.slice()
      copy[i] = { text: ' '.repeat(virtualIndent) + rest, no: line.no }
      const [value, ni] = parseMap(copy, i, virtualIndent)
      arr.push(value)
      i = ni
      continue
    }

    arr.push(parseScalar(rest))
    i += 1
  }
  return [arr, i]
}

function parseNode(lines, start, indent) {
  const line = lines[start]
  const t = line.text.trim()
  if (t.startsWith('- ') || t === '-') return parseSeq(lines, start, indent)
  return parseMap(lines, start, indent)
}

/** 解析 YAML 文本为 JS 对象。空文本返回 null。 */
export function parseYaml(text) {
  const lines = []
  String(text)
    .split(/\r?\n/)
    .forEach((raw, idx) => {
      const stripped = stripComment(raw)
      if (stripped.trim() === '') return
      lines.push({ text: stripped.replace(/\s+$/, ''), no: idx + 1 })
    })
  if (lines.length === 0) return null

  const [value, consumed] = parseNode(lines, 0, indentOf(lines[0].text))
  if (consumed !== lines.length) {
    fail('存在未能解析的多余内容', lines[consumed].text, lines[consumed].no)
  }
  return value
}
