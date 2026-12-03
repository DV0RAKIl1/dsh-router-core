/**
 * 把 examples/suppliers/runtime/providers.js 内联成 src/suppliers/responses-runtime.ts。
 *
 * 为什么内联：loader 只扫「用户 profile 的 suppliers/」和「插件页的行」两条路，
 * 内置扫包内目录那条路已经删了（见 src/suppliers/loader.ts 顶部注释）。
 * 「添加供应商」按钮要在写 providers.json 时顺手把运行时落到缺它的 profile，
 * 于是包得自己带着一份模板源码 —— 内联成字符串常量最稳，不依赖安装后的目录布局。
 *
 * 只跑一次也行（幂等），构建链里放在 check-css 之前。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const source = readFileSync(join(root, 'examples', 'suppliers', 'runtime', 'providers.js'), 'utf8')
const packageJson = readFileSync(join(root, 'examples', 'suppliers', 'runtime', 'package.json'), 'utf8')

// JSON.stringify 处理掉引号/反引号/控制符；字符串插值不受影响。
const out = [
  '/**',
  ' * 由 scripts/embed-responses-runtime.mjs 生成 —— 勿手改。',
  ' * 源：examples/suppliers/runtime/providers.js',
  ' */',
  `export const RESPONSES_RUNTIME_SOURCE = ${JSON.stringify(source)}`,
  `export const RESPONSES_RUNTIME_PACKAGE_JSON = ${JSON.stringify(packageJson)}`,
  '',
].join('\n')

writeFileSync(join(root, 'src', 'suppliers', 'responses-runtime.ts'), out)
console.log(`✓ 内联运行时模板：${source.length} 字符 → src/suppliers/responses-runtime.ts`)
