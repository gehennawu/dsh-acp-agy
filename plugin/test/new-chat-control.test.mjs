import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

test('multi-session headers expose a standalone running control and a merged new/history trigger while legacy fresh flow stays intact', () => {
  assert.match(SOURCE, /className: 'dsh-agchat-running-btn'/)
  assert.match(SOURCE, /className: 'dsh-agchat-running-pop'/)
  assert.match(SOURCE, /!viewing && !hasSessionSlots && \(permissionWaiting \|\| elicitationWaiting\)/)
  assert.match(SOURCE, /if \(isCurrent\) \{\s*if \(state === 'permission' \|\| state === 'question' \|\| permissionWaiting \|\| elicitationWaiting\) \{\s*jumpToWaitingCard\(\)/)
  assert.match(SOURCE, /'data-merged': hasSessionSlots && !viewing \? 'true' : undefined/)
  assert.match(SOURCE, /connected && !viewing && !hasSessionSlots \? h\('button', \{/)
  assert.match(SOURCE, /className: 'dsh-agchat-launcher-card'/)
  assert.match(SOURCE, /const renderNewChatControls = \(\) => \{\s*if \(!hasSessionSlots \|\| snapshot === null\) return null/)
  assert.match(SOURCE, /const split = !inRightSidebar && \(newChatProjects\.length > 0 \|\| canCreateProjectNow\)/)
  assert.match(SOURCE, /const startNewChat = \(directory\) => \{\s*if \(!hasSessionSlots \|\| newChatBlocked\) return[\s\S]*?void createNewSession\(directory, false\)/)
  assert.match(SOURCE, /title: t\('session\.menu\.new'\),\s*'aria-label': t\('session\.menu\.new'\),\s*disabled: newChatBlocked,\s*onClick: \(\) => startNewChat\(newChatDirectory\),/)
})

test('a valid explicit project choice wins over the current session in both header locations', () => {
  assert.match(SOURCE, /const explicitNewChatDirectory = typeof workspace\.explicit === 'string' && directoryPaths\.has\(workspace\.explicit\)\s*\? workspace\.explicit\s*: ''/)
  assert.match(SOURCE, /\? \(explicitNewChatDirectory \|\| previewDirectory \|\| launchDirectory\)/)
  assert.match(SOURCE, /: \(explicitNewChatDirectory \|\| viewingHistory\?\.project \|\| connectedDirectory \|\| activeSessionDirectory/)
})

test('project choices start directly in the selected directory and keep popovers exclusive', () => {
  assert.match(SOURCE, /onClick: \(\) => start\(option\.path\)/)
  assert.match(SOURCE, /closeSessionMenu\(false\)\s*closeMoreMenu\(false\)\s*closeDiagnostics\(false\)\s*setMenu\(null\)\s*setSlotSwitcherOpen\(false\)/)
  assert.match(SOURCE, /closeNewChatMenu\(false\)\s*openNewProjectFlow\(\)/)
})

test('the bottom shortcut is plus-only, available only with session slots, and adds no extra ref', () => {
  assert.match(SOURCE, /const renderQuickNew = \(\) => \{\s*if \(!hasSessionSlots\) return null/)
  assert.match(SOURCE, /\}, h\(PlusIcon, \{ size: 16 \}\)\)/)
  assert.doesNotMatch(SOURCE, /quickNewRef/)
})

test('the project menu is anchored to the header and stays inside narrow panes', () => {
  assert.match(SOURCE, /\.dsh-agchat-newchat-menu \{ position:absolute; top:calc\(100% \+ 6px\); right:0; z-index:34;[^}]*width:min\(260px, 100%\); max-width:100%;/)
  assert.doesNotMatch(SOURCE, /\.dsh-agchat-newchat-menu \{[^}]*100cqw/)
  assert.match(SOURCE, /@container dsh-agchat-pane \(max-width: 340px\) \{\s*\.dsh-agchat\[data-surface='right'\] \.dsh-agchat-newchat-label \{ display:none; \}/)
})
