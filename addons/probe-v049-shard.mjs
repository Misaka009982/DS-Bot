import { spawnSync } from 'node:child_process'
import { resolve, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// 在添加探针前按真实文件大小锁定分片；不让诊断行数改变并发邻居或顺序。
const root = resolve(process.argv[2])
const plugin = join(root, 'ds-bot')
const { discoverTopLevelTests, partitionTestFiles } = await import(pathToFileURL(join(plugin, 'scripts/run-tests-shard.mjs')))
const shards = partitionTestFiles(discoverTopLevelTests(join(plugin, 'test')), 4)
const index = shards.findIndex(files => files.includes('test/orphan-tool-use-recovery.test.js'))
if (index < 0) throw new Error('没有找到恢复回归所属分片')
const files = shards[index]
console.log(JSON.stringify({ shard: index + 1, total: 4, files }, null, 2))
const probe = fileURLToPath(new URL('./probe-v049-recovery.mjs', import.meta.url))
const patched = spawnSync(process.execPath, [probe, root], { stdio: 'inherit' })
if (patched.status !== 0) process.exit(patched.status ?? 1)
const result = spawnSync(process.execPath, ['--import', './test/harness-resolve.mjs', '--test', '--test-concurrency=2', '--test-timeout=120000', '--test-force-exit', ...files], { cwd: plugin, stdio: 'inherit' })
if (result.error) console.error(result.error)
process.exit(result.status ?? 1)
