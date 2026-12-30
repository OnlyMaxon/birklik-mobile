/**
 * Прогон выкладки снимков (`src/services/listing-service.ts`, `uploadImages`).
 *
 * Запуск:  node tests/upload-pipeline/run.mjs
 *
 * Устроено как соседний прогон повторов: ставить ничего не надо и НЕЛЬЗЯ —
 * `pnpm` в этом проекте запрещён. Проверяемый файл копируется в песочницу, и
 * в нём правятся ТОЛЬКО строки ввоза родных модулей, которых в Node не бывает:
 * обработка картинок, Storage, Firestore. Каждая правка печатается ниже, чтобы
 * видно было, что проверяется подлинный код, а не его пересказ.
 */
import {cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {spawnSync} from 'node:child_process'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..')
const core = join(root, 'core', 'src')
const sandbox = join(here, '.sandbox')

rmSync(sandbox, {recursive: true, force: true})
mkdirSync(sandbox, {recursive: true})

// Подлинные файлы, которые ввозит проверяемый: правила повтора и передний план.
cpSync(join(root, 'src', 'lib', 'foreground.ts'), join(sandbox, 'foreground.ts'))
const retry = readFileSync(join(root, 'src', 'lib', 'upload-retry.ts'), 'utf8')
writeFileSync(
  join(sandbox, 'upload-retry.ts'),
  retry.replace("from '@/lib/foreground'", "from './foreground.ts'")
)

// `foreground.ts` ввозит `AppState` из react-native. Подделка берётся у
// соседнего прогона, чтобы их не стало две.
mkdirSync(join(sandbox, 'node_modules', 'react-native'), {recursive: true})
cpSync(
  join(here, '..', 'upload-retry', 'stub-react-native.js'),
  join(sandbox, 'node_modules', 'react-native', 'index.js')
)
writeFileSync(
  join(sandbox, 'node_modules', 'react-native', 'package.json'),
  JSON.stringify({name: 'react-native', version: '0.0.0-stub', main: 'index.js'})
)

cpSync(join(here, 'stubs.ts'), join(sandbox, 'stubs.ts'))
cpSync(join(here, 'check.ts'), join(sandbox, 'check.ts'))

const rewrites = [
  ["import {PixelRatio} from 'react-native'", "import {PixelRatio} from './stubs.ts'"],
  [
    "import {addDoc, collection, doc, updateDoc} from '@react-native-firebase/firestore'",
    "import {addDoc, collection, doc, updateDoc} from './stubs.ts'"
  ],
  [
    "import {deleteObject, getDownloadURL, ref, putFile} from '@react-native-firebase/storage'",
    "import {deleteObject, getDownloadURL, ref, putFile} from './stubs.ts'"
  ],
  [
    "import * as ImageManipulator from 'expo-image-manipulator'",
    "import {ImageManipulator} from './stubs.ts'"
  ],
  // Типы стираются вместе со строкой ввоза — подменять нечем и незачем.
  ["import type {Amenity, LocationCategory, Property, PropertyType} from '@birklik/core/types'", ''],
  ["from '@birklik/core/data'", "from './stubs.ts'"],
  ["from '@birklik/core/utils/images'", "from './stubs.ts'"],
  ["from '@birklik/core/utils/localized'", "from './stubs.ts'"],
  ["from '@birklik/core/utils/geocode'", "from './stubs.ts'"],
  ["from '@/lib/upload-retry'", "from './upload-retry.ts'"],
  ["import {auth, db, storage} from '@/lib/firebase'", "import {auth, db, storage} from './stubs.ts'"]
]

let source = readFileSync(join(root, 'src', 'services', 'listing-service.ts'), 'utf8')
console.log('подменено при копировании — только строки ввоза:')
for (const [from, to] of rewrites) {
  if (!source.includes(from)) {
    console.error(`  НЕ НАШЁЛСЯ ввоз: ${from}`)
    console.error('  Проверь listing-service.ts — прогон сверяет подлинный файл.')
    process.exit(1)
  }
  source = source.replaceAll(from, to)
  console.log(`  ${from}\n    → ${to}`)
}
writeFileSync(join(sandbox, 'listing-service.ts'), source)

const result = spawnSync(process.execPath, ['--experimental-strip-types', 'check.ts'], {
  cwd: sandbox,
  stdio: 'inherit',
  env: {...process.env, NODE_NO_WARNINGS: '1'}
})
rmSync(sandbox, {recursive: true, force: true})
process.exit(result.status ?? 1)
