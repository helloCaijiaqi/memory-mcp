// memory-mcp 的 DSH 媒体规范插件安装脚本（2026-11-29 媒体管道 v5）。
//
// 把 dsh-plugin/ 物化为独立 DSH bundle 并完成注册（rolecard-mcp 同款流程）：
//   ① ~/.dsh/plugins/<bundle> 真实目录（reuse 不删，幂等）
//   ② profile node_modules junction link + package.json 声明（link 依赖 + bundles 条目）
//
// ⚠️ entry 单一事实源 = bundle 自带的 patch.yml（dsh.bundle.patch 声明）。
// DSH 组装规则（packages/boot/app-boot/src/profile.ts）：bundles 清单顺序的各
// bundle patch 层 + cordis.patch.yml 用户层**全拼接、不去重**——同一 entry 写
// 两处会双实例化（waterfall 注册两次、规范 section 双份）。因此本脚本**绝不**
// 字面追加 cordis.patch.yml。
//
// 物化/链接/manifest 语义复用 qq-bridge/scripts/lib/dsh-bundle.mjs 的已验证实现。
// 幂等：重复运行无副作用；完成后需重启 DSH 生效。

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_PROFILE,
  resolveProfileDir,
  planMaterializeDir,
  applyMaterializeDir,
  copyFileIfChanged,
  planDirLink,
  applyDirLink,
  readProfilePackage,
  patchProfilePackage,
  serializeProfilePackage,
} from '../../qq-bridge/bridge/scripts/lib/dsh-bundle.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const sourceDir = path.resolve(here, '..', 'dsh-plugin')
const BUNDLE_NAME = 'memory-preset'
// 双插件单 bundle（2026-12-04）：rolecard-persona（人格段）+ memory-preset（规范段）
// 同 bundle 部署，patch.yml 双 entry 声明——一条安装命令物化齐。
const PLUGIN_FILES = ['memory-preset.mjs', 'rolecard-persona.mjs']

const log = (msg) => console.log(`[install:dsh-plugin] ${msg}`)

function main() {
  const profile = process.argv[2] ?? DEFAULT_PROFILE
  const profileDir = resolveProfileDir(profile)
  log(`profile=${profile}（${profileDir}）`)

  // ① 物化 bundle 真实目录（reuse 语义：不删既有目录）。
  // 位置惯例：~/.dsh/plugins/<bundle>（profileDir 上两级），node_modules link
  // 与裸说明符解析都按此。
  const pluginsDir = path.join(profileDir, '..', '..', 'plugins', BUNDLE_NAME)
  const planned = planMaterializeDir(pluginsDir)
  applyMaterializeDir(planned, { log })
  let copied = 0
  for (const name of ['package.json', 'patch.yml', ...PLUGIN_FILES]) {
    const written = copyFileIfChanged(path.join(sourceDir, name), path.join(pluginsDir, name))
    if (written) copied += 1
  }
  log(`物化 ${pluginsDir}（${planned.action}，${copied} 个文件更新）`)

  // ② profile node_modules junction + package.json 声明
  const nodeModules = path.join(profileDir, 'node_modules')
  const linkPlanned = planDirLink(path.join(nodeModules, BUNDLE_NAME), pluginsDir, { requireTarget: false })
  const linkResult = applyDirLink(linkPlanned)
  log(`node_modules link：${linkResult.action}${linkResult.written ? '（已写）' : ''}`)

  const pkgPath = path.join(profileDir, 'package.json')
  const pkg = readProfilePackage(pkgPath)
  // patchProfilePackage 返回包装对象 { pkg, changed, dependency, bundleAdded }——
  // 落盘必须用 .pkg（裸 package.json 结构），linkDir 传绝对路径。
  const patched = patchProfilePackage(pkg, { name: BUNDLE_NAME, linkDir: pluginsDir })
  fs.writeFileSync(pkgPath, serializeProfilePackage(patched.pkg), 'utf8')
  log(`profile package.json 已声明 link 依赖（${patched.dependency}）与 bundles 条目`)

  log('完成——重启 DSH 后 media-preset section 生效（system 层注入）')
}

main()
