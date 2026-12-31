/** 配置加载：统一入口，避免每个模块各自读文件。 */
import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { parseYaml } from './yaml.mjs'

export function readYaml(file) {
  if (!existsSync(file)) throw new Error(`配置缺失：${file}`)
  return parseYaml(readFileSync(file, 'utf8'))
}

export function readJson(file, fallback = null) {
  if (!existsSync(file)) return fallback
  const text = readFileSync(file, 'utf8').trim()
  if (text === '') return fallback
  try {
    return JSON.parse(text)
  } catch (err) {
    throw new Error(`配置文件不是合法 JSON：${file}\n  ${err.message}`)
  }
}

/** 项目根目录（本文件位于 <root>/src/lib/）。 */
export const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..')

export function loadConfig(root = ROOT) {
  const topics = readYaml(path.join(root, 'config/topics.yml'))
  const sources = readYaml(path.join(root, 'config/sources.yml'))
  const profile = readYaml(path.join(root, 'config/profile.yml'))

  // state/weights.json 由 M4 自学习写入；缺失或为空时回落到 config/sources.yml 的初始权重
  const override = readJson(path.join(root, 'state/weights.json'), {}) ?? {}
  const weights = {}
  for (const s of sources.sources ?? []) weights[s.id] = s.weight ?? 1
  for (const [k, v] of Object.entries(override)) {
    if (typeof v === 'number' && Number.isFinite(v)) weights[k] = v
  }

  const paths = {}
  for (const [k, v] of Object.entries(profile.paths ?? {})) paths[k] = path.join(root, v)

  return { root, topics, sources, profile, weights, paths }
}
