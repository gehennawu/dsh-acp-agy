/**
 * Browser entry for the package-local `client.markdown.js` chunk.
 *
 * The client loads this chunk on demand through `require.async`, so `marked`
 * arrives only when the Antigravity panel first renders assistant text. React
 * stays an external module request and is supplied by the page module table.
 */
import { createMarkdownRenderer, tokenizeCode } from './markdown.js'
import * as React from 'react'

/** Render Markdown source as React children for the transcript. */
export const renderMarkdown = createMarkdownRenderer(React.createElement)
export { tokenizeCode }
