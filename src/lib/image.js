// Shrink an uploaded image on a <canvas> so the base64 string stays small enough to commit to library.json.
// Scales proportionally (same width:height as the original, longest side <= maxSize): never cropped, never stretched.
export function compressImage(file, { maxSize = 500, quality = 0.85 } = {}) {
  return new Promise((resolve, reject) => {
    if (!file || !file.type.startsWith('image/')) return reject(new Error('Please choose an image file'))
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      const scale = Math.min(1, maxSize / Math.max(img.width, img.height))
      const w = Math.max(1, Math.round(img.width * scale))
      const h = Math.max(1, Math.round(img.height * scale))
      const canvas = document.createElement('canvas')
      canvas.width = w
      canvas.height = h
      const ctx = canvas.getContext('2d')
      // keep the original format: PNG stays PNG (with transparency), JPEG stays JPEG, WebP stays WebP; GIF becomes PNG
      const type = ['image/png', 'image/jpeg', 'image/webp'].includes(file.type) ? file.type : file.type === 'image/gif' ? 'image/png' : 'image/jpeg'
      if (type === 'image/jpeg') {
        ctx.fillStyle = '#fff' // JPEG has no alpha
        ctx.fillRect(0, 0, w, h)
      }
      ctx.drawImage(img, 0, 0, w, h)
      URL.revokeObjectURL(url)
      let out = canvas.toDataURL(type, quality)
      if (!out.startsWith('data:' + type)) out = canvas.toDataURL('image/jpeg', quality) // browser can't encode that type
      resolve(out)
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('Could not read that image'))
    }
    img.src = url
  })
}

// "data:image/webp;base64,AAAA" -> { mime, ext, base64 }
export function parseDataUrl(u) {
  const m = /^data:(image\/[a-z0-9.+-]+);base64,(.*)$/is.exec(u || '')
  if (!m) return null
  const mime = m[1].toLowerCase()
  const ext = { 'image/webp': 'webp', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/svg+xml': 'svg', 'image/avif': 'avif' }[mime] || 'img'
  return { mime, ext, base64: m[2] }
}
