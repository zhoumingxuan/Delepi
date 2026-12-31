// Run with node scripts/generate-icons.cjs after changing the renderer's SVG.
const { readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const sharp = require('sharp')

const root = join(__dirname, '..')
const mark = readFileSync(join(root, 'src/renderer/assets/delepi.svg'), 'utf8')
const windows = [16, 20, 24, 30, 32, 36, 40, 48, 60, 64, 72, 80, 96, 128, 256]
const mac = [
  ['icp4', 16], ['ic11', 32], ['icp5', 32], ['ic12', 64], ['ic07', 128],
  ['ic13', 256], ['ic08', 256], ['ic14', 512], ['ic09', 512], ['ic10', 1024],
]

async function render(svg, sizes) {
  const pngs = new Map()
  for (const size of new Set(sizes)) {
    const png = await sharp(Buffer.from(svg), { density: 144 })
      .resize(size, size).png().toBuffer()
    pngs.set(size, png)
  }
  return pngs
}

function ico(pngs) {
  // ICONDIR and one ICONDIRENTRY per PNG. Width/height 0 represents 256.
  const directory = Buffer.alloc(6 + 16 * windows.length)
  directory.writeUInt16LE(1, 2)
  directory.writeUInt16LE(windows.length, 4)
  let offset = directory.length
  const images = windows.map((size, i) => {
    const png = pngs.get(size)
    const start = 6 + 16 * i
    directory[start] = directory[start + 1] = size === 256 ? 0 : size
    directory.writeUInt16LE(1, start + 4)
    directory.writeUInt16LE(32, start + 6)
    directory.writeUInt32LE(png.length, start + 8)
    directory.writeUInt32LE(offset, start + 12)
    offset += png.length
    return png
  })
  return Buffer.concat([directory, ...images])
}

function chunk(tag, data) {
  const header = Buffer.alloc(8)
  header.write(tag, 'ascii')
  header.writeUInt32BE(8 + data.length, 4)
  return Buffer.concat([header, data])
}

async function main() {
  const plain = await render(mark, [...windows, 512])
  // Keep the macOS plate and its transparent margins out of the shared artwork.
  const plate = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">
    <rect x="100" y="108" width="824" height="824" rx="184" fill="#112250" opacity=".12"/>
    <rect x="100" y="100" width="824" height="824" rx="184" fill="#f6f8ff"/>
    ${mark.replace('<svg ', '<svg x="150" y="150" width="724" height="724" ')}
  </svg>`
  const plated = await render(plate, mac.map(([, size]) => size))
  const entries = mac.map(([type, size]) => chunk(type, plated.get(size)))
  const files = {
    'icon.png': plain.get(512),
    'icon.ico': ico(plain),
    'icon-mac.png': plated.get(1024),
    'icon-mac.icns': chunk('icns', Buffer.concat(entries)),
  }
  for (const [name, data] of Object.entries(files)) {
    writeFileSync(join(root, 'resources', name), data)
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
