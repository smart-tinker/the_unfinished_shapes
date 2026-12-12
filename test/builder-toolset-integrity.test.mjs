import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import { createRequire } from "node:module"
import { createServer } from "node:http"
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import * as tar from "tar"

const require = createRequire(import.meta.url)
const { downloadBuilderToolset } = require("app-builder-lib/out/util/electronGet.js")

async function createTarGz(root, label, entryName, body) {
  const workDir = path.join(root, label)
  const archiveRoot = `root-${label}`
  const archivePath = path.join(workDir, "toolset.tar.gz")
  await mkdir(path.join(workDir, archiveRoot), { recursive: true })
  await writeFile(path.join(workDir, archiveRoot, entryName), body)
  await tar.create({ cwd: workDir, file: archivePath, gzip: true }, [archiveRoot])
  return readFile(archivePath)
}

async function containsFileNamed(directory, fileName) {
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (error.code === "ENOENT") return false
    throw error
  }
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name)
    if (entry.isFile() && entry.name === fileName) return true
    if (entry.isDirectory() && await containsFileNamed(entryPath, fileName)) return true
  }
  return false
}

test("downloadBuilderToolset verifies SHA-256 before extracting tar.gz", async () => {
  const tempRoot = await mkdtemp(path.join(tmpdir(), "tus-toolset-integrity-"))
  const cacheRoot = path.join(tempRoot, "cache")
  const fixtureRoot = path.join(tempRoot, "fixtures")
  const filenameWithExt = "toolset.tar.gz"
  const token = randomUUID()
  const goodRelease = `tus-toolset-good-${token}`
  const changedRelease = `tus-toolset-changed-${token}`
  const entryRoot = path.join(cacheRoot, changedRelease)
  const environmentNames = [
    "ELECTRON_BUILDER_CACHE",
    "ELECTRON_BUILDER_BINARIES_ALLOW_HTTP",
    "NPM_CONFIG_ELECTRON_BUILDER_BINARIES_MIRROR",
    "npm_config_electron_builder_binaries_mirror",
    "npm_package_config_electron_builder_binaries_mirror",
    "ELECTRON_BUILDER_BINARIES_MIRROR",
    "ELECTRON_DOWNLOAD_CACHE_MODE",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "http_proxy",
    "https_proxy",
  ]
  const previousEnvironment = new Map(environmentNames.map(name => [name, process.env[name]]))
  let server

  try {
    await mkdir(fixtureRoot, { recursive: true })
    const goodArchive = await createTarGz(fixtureRoot, "good", "verified.txt", "verified toolset")
    const changedArchive = await createTarGz(fixtureRoot, "changed", "changed.txt", "different valid toolset")
    const expectedSha256 = createHash("sha256").update(goodArchive).digest("hex")
    assert.notEqual(expectedSha256, createHash("sha256").update(changedArchive).digest("hex"))

    const archiveByPath = new Map([
      [`/good/${filenameWithExt}`, goodArchive],
      [`/changed/${filenameWithExt}`, changedArchive],
      [`/${goodRelease}/${filenameWithExt}`, goodArchive],
      [`/${changedRelease}/${filenameWithExt}`, changedArchive],
    ])
    const requests = []
    server = createServer((request, response) => {
      const requestPath = new URL(request.url ?? "/", "http://127.0.0.1").pathname
      requests.push(`${request.method} ${requestPath}`)
      const archive = archiveByPath.get(requestPath)
      if (!archive) {
        response.writeHead(404, { connection: "close" })
        response.end()
        return
      }
      response.writeHead(200, { "content-length": archive.length, connection: "close" })
      response.end(archive)
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const address = server.address()
    assert.ok(address && typeof address === "object")
    const origin = `http://127.0.0.1:${address.port}`

    process.env.ELECTRON_BUILDER_CACHE = cacheRoot
    process.env.ELECTRON_BUILDER_BINARIES_ALLOW_HTTP = "true"
    process.env.ELECTRON_DOWNLOAD_CACHE_MODE = ""
    for (const name of [
      "NPM_CONFIG_ELECTRON_BUILDER_BINARIES_MIRROR",
      "npm_config_electron_builder_binaries_mirror",
      "npm_package_config_electron_builder_binaries_mirror",
      "ELECTRON_BUILDER_BINARIES_MIRROR",
    ]) process.env[name] = origin
    for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) process.env[name] = ""

    const goodDir = await downloadBuilderToolset({
      releaseName: goodRelease,
      filenameWithExt,
      checksums: { [filenameWithExt]: expectedSha256 },
      overrideUrl: `${origin}/good`,
    })
    assert.equal(await readFile(path.join(goodDir, "verified.txt"), "utf8"), "verified toolset")

    await assert.rejects(
      downloadBuilderToolset({
        releaseName: changedRelease,
        filenameWithExt,
        checksums: { [filenameWithExt]: expectedSha256 },
        overrideUrl: `${origin}/changed`,
      }),
      error => /checksum/i.test(String(error.message)),
    )
    assert.equal(await containsFileNamed(entryRoot, "changed.txt"), false)
    assert.deepEqual(
      [...new Set(requests)].sort(),
      [`GET /changed/${filenameWithExt}`, `GET /good/${filenameWithExt}`].sort(),
    )
  } finally {
    if (server?.listening) await new Promise(resolve => server.close(resolve))
    for (const name of environmentNames) {
      const value = previousEnvironment.get(name)
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await rm(tempRoot, { recursive: true, force: true })
  }
})
