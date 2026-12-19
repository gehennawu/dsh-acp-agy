/** Lazy browser-only raster conversion. No attachment data leaves the browser here. */
window.__ModuleLoader__.load({
  id: 'dsh-acp-agy',
  chunk: 'client.images.js',
  factory() {
    const IMAGE_COMPRESS_MAX_EDGE = 2000
    const IMAGE_COMPRESS_QUALITIES = [0.88, 0.78, 0.66, 0.54]
    const IMAGE_COMPRESS_SCALES = [1, 0.75, 0.55]
    const COMPRESSIBLE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/bmp'])

    /**
     * Scale dimensions proportionally so neither edge exceeds `maxEdge`.
     * @param {number} width - natural width.
     * @param {number} height - natural height.
     * @param {number} [maxEdge] - maximum edge length in px.
     * @returns {{width: number, height: number} | null} target dimensions, or null when invalid.
     */
    function computeScaledDimensions(width, height, maxEdge = IMAGE_COMPRESS_MAX_EDGE) {
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null
      const limit = Number.isFinite(maxEdge) && maxEdge > 0 ? maxEdge : IMAGE_COMPRESS_MAX_EDGE
      const longest = Math.max(width, height)
      if (longest <= limit) return { width: Math.round(width), height: Math.round(height) }
      const ratio = limit / longest
      return {
        width: Math.max(1, Math.round(width * ratio)),
        height: Math.max(1, Math.round(height * ratio)),
      }
    }

    /**
     * Update an attachment filename extension after transcoding to JPEG so the
     * displayed name matches the refreshed MIME type.
     * @param {string} name - original filename.
     * @param {string} mimeType - target MIME type.
     * @returns {string} updated filename.
     */
    function replaceImageExtension(name, mimeType) {
      if (mimeType !== 'image/jpeg' || typeof name !== 'string' || name.trim() === '') return name
      const trimmed = name.trim()
      if (/\.jpe?g$/i.test(trimmed)) return trimmed
      if (/\.(?:png|webp|bmp)$/i.test(trimmed)) return trimmed.replace(/\.(?:png|webp|bmp)$/i, '.jpg')
      return `${trimmed}.jpg`
    }

    /**
     * Compress an oversized raster image on the client so pasted screenshots
     * fit within `maxBytes`. Images already within budget are never re-encoded.
     * Returns null when compression is unavailable or cannot reach the budget,
     * letting the caller fall back to the ordinary `attachment-too-large` error.
     * @param {File} file - candidate image file.
     * @param {string} mimeType - resolved MIME type.
     * @param {string} name - display filename.
     * @param {number} maxBytes - target byte budget.
     * @param {{decodeImage?: Function, createCanvas?: Function}} [deps] - test seams.
     * @returns {Promise<{bytes: Uint8Array, size: number, mimeType: string, name: string, originalSize: number, originalFormat: string} | null>} compressed image or null.
     */
    async function compressImageToBudget(file, mimeType, name, maxBytes, deps = {}) {
      const lowerMime = typeof mimeType === 'string' ? mimeType.toLowerCase() : ''
      if (!COMPRESSIBLE_IMAGE_MIMES.has(lowerMime)) return null
      if (!Number.isFinite(maxBytes) || maxBytes <= 0 || typeof file?.size !== 'number' || file.size <= maxBytes) return null
      const createCanvas = typeof deps.createCanvas === 'function'
        ? deps.createCanvas
        : (w, h) => {
          if (typeof document === 'undefined') return null
          const canvas = document.createElement('canvas')
          canvas.width = w
          canvas.height = h
          return canvas
        }
      const decodeImage = typeof deps.decodeImage === 'function'
        ? deps.decodeImage
        : async (source) => {
          if (typeof createImageBitmap === 'function') {
            const bitmap = await createImageBitmap(source)
            return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close?.() }
          }
          if (typeof Image === 'function' && typeof URL?.createObjectURL === 'function') {
            const url = URL.createObjectURL(source)
            try {
              const img = await new Promise((resolve, reject) => {
                const el = new Image()
                el.onload = () => resolve(el)
                el.onerror = reject
                el.src = url
              })
              return { source: img, width: img.naturalWidth || img.width, height: img.naturalHeight || img.height, close: () => {} }
            } finally {
              URL.revokeObjectURL?.(url)
            }
          }
          return null
        }

      let decoded = null
      try {
        decoded = await decodeImage(file)
        if (decoded === null || decoded === undefined) return null
        const base = computeScaledDimensions(decoded.width, decoded.height, IMAGE_COMPRESS_MAX_EDGE)
        if (base === null) return null
        for (const scale of IMAGE_COMPRESS_SCALES) {
          const targetW = Math.max(1, Math.round(base.width * scale))
          const targetH = Math.max(1, Math.round(base.height * scale))
          const canvas = createCanvas(targetW, targetH)
          if (canvas === null || typeof canvas.getContext !== 'function') return null
          const ctx = canvas.getContext('2d')
          if (ctx === null || ctx === undefined) return null
          ctx.drawImage(decoded.source, 0, 0, targetW, targetH)
          for (const quality of IMAGE_COMPRESS_QUALITIES) {
            const blob = await new Promise(resolve => {
              if (typeof canvas.toBlob === 'function') {
                canvas.toBlob(result => resolve(result), 'image/jpeg', quality)
              } else {
                resolve(null)
              }
            })
            if (blob === null || blob === undefined || typeof blob.size !== 'number' || blob.size <= 0) continue
            // Canvas may silently substitute PNG for an unsupported encoder.
            if (blob.type !== 'image/jpeg') return null
            if (blob.size <= maxBytes) {
              const bytes = new Uint8Array(await blob.arrayBuffer())
              if (bytes.byteLength > 0 && bytes.byteLength <= maxBytes) {
                return {
                  bytes,
                  size: bytes.byteLength,
                  mimeType: 'image/jpeg',
                  name: replaceImageExtension(name, 'image/jpeg'),
                  originalSize: file.size,
                  originalFormat: lowerMime.slice(6).toUpperCase(),
                }
              }
            }
          }
        }
        return null
      } catch {
        return null
      } finally {
        try { decoded?.close?.() } catch {}
      }
    }
    return { computeScaledDimensions, replaceImageExtension, compressImageToBudget }
  },
})
