import { createElement as h, useRef, useState } from 'react'
import { language } from '../i18n.js'
import { isLocalRoute } from '../agent-routes.js'
import { extraText } from '../../shared/extras/copy.js'

const text = (key, params) => extraText(key, language(), params)

export const hasBotReplyMode = roster => roster.extras?.defaults?.schema === 1
  && ['steer', 'queue'].includes(roster.extras.defaults.botReplyMode)
export const hasMemoryModel = roster => roster.extras?.memoryModel?.schema === 1 && roster.memory !== false
export const showReviewModel = roster => roster.memoryReviewAvailable === true
  && !(roster.extras?.memoryModel?.schema === 1 && roster.prefs?.memoryModel)

export function DefaultExtras({ roster, actions, run, Row, Switch, Choice }) {
  const [busy, setBusy] = useState(false)
  const saving = useRef(false)
  const defaults = roster.extras?.defaults
  if (defaults?.schema !== 1 || typeof actions.extraSetDefaults !== 'function') return null
  const save = patch => {
    if (saving.current || roster.readOnly) return
    saving.current = true
    setBusy(true)
    void run(Promise.resolve().then(() => actions.extraSetDefaults(patch))).finally(() => { saving.current = false; setBusy(false) })
  }
  const disabled = busy || Boolean(roster.readOnly)
  return [
    h(Row, { key: 'archive-default', label: text('Archive inactive sessions by default'), hint: text('Applies to Bots that follow basic settings. Keeps the 24-hour limit and all active-work protections.') },
      h(Switch, { label: text('Archive inactive sessions by default'), on: defaults.autoArchive === true, disabled, onChange: autoArchive => save({ autoArchive }) })),
    hasBotReplyMode(roster) && h(Row, {
      key: 'bot-replies', label: text('Bot replies'), settingId: 'bot-replies',
      hint: text('In private chats, steer delivers delegation results at the next available step. Queue waits until the current turn ends.'),
    }, h(Choice, {
      label: text('Bot replies'), value: defaults.botReplyMode, disabled,
      options: [['steer', 'Steer'], ['queue', 'Queue']],
      pick: botReplyMode => save({ botReplyMode }),
    })),
  ]
}

export function MemoryModelSettings({ roster, actions, run, Row, ModelMenu }) {
  const [busy, setBusy] = useState(false)
  const saving = useRef(false)
  const selection = roster.prefs?.memoryModel
  const supported = hasMemoryModel(roster) && typeof actions.setPrefs === 'function'
  const current = useRef(null)
  current.current = { selection, supported, readOnly: Boolean(roster.readOnly), actions }
  if (!supported) return null
  const allowed = () => current.current.supported && !current.current.readOnly
    && current.current.selection === selection && current.current.actions === actions
  const save = next => {
    if (saving.current || !allowed()) return Promise.resolve(false)
    saving.current = true
    setBusy(true)
    return Promise.resolve(run(Promise.resolve().then(() => allowed() ? actions.setPrefs({ memoryModel: next }) : false)))
      .finally(() => { saving.current = false; setBusy(false) })
  }
  const disabled = busy || Boolean(roster.readOnly)
  return h(Row, { label: text('Memory model'), className: 'bt-set-model', settingId: 'memory-model',
    hint: text('Used for memory reviews, tidying, summaries and learning, including local Bots. Takes priority over the review model. Default thinking follows the selected model.') },
  h(ModelMenu, {
    key: `${selection?.model ?? 'inherit'}:${disabled}`,
    bot: { id: 'memory-model', name: text('Memory model'), model: selection?.model, effort: selection?.effort },
    roster: { ...roster, models: (roster.models ?? []).filter(model => !isLocalRoute(model.ref)) },
    actions, run, wide: true, withEfforts: true, disabled,
    onPick: model => save({ model }),
    onPickEffort: effort => selection?.model
      ? save({ model: selection.model, ...(effort === undefined || effort === null ? {} : { effort }) })
      : Promise.resolve(false),
  }),
  selection ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled, onClick: () => save(null) }, text('Use review/Bot defaults'))
    : h('span', { className: 'bt-set-hint' }, text('Using review/Bot defaults')))
}

export function BotExtras({ bot, roster, actions, run, Card, Row, Switch, Choice }) {
  const [busy, setBusy] = useState(false)
  if (roster.extras?.schema !== 1) return null
  const save = patch => {
    if (busy) return
    setBusy(true)
    void run(actions.extraSetBot(bot.id, patch)).finally(() => setBusy(false))
  }
  const defaults = roster.extras.defaults?.schema === 1 ? roster.extras.defaults : undefined
  const archive = bot.extras?.autoArchive ?? (defaults?.autoArchive === true)
  const archiveMode = typeof bot.extras?.autoArchive === 'boolean' ? bot.extras.autoArchive ? 'on' : 'off' : 'inherit'
  const disabled = busy || Boolean(roster.readOnly)
  return h(Card, { title: text('Extra settings') },
    h(Row, { label: text('Archive inactive sessions'), hint: text('Only ended background sessions and earlier parts inactive for over 24 hours. Keeps history; skips queues, approvals and running work.'), stack: Boolean(defaults) },
      defaults ? h(Choice, { value: archiveMode, disabled, label: text('Archive inactive sessions'), translate: false,
        pick: value => save({ autoArchive: value === 'inherit' ? null : value === 'on' }),
        options: [['inherit', text('Follow basic settings ({value})', { value: text(defaults.autoArchive ? 'On' : 'Off') })], ['on', text('On')], ['off', text('Off')]] })
        : h(Switch, { label: text('Archive inactive sessions'), on: archive, disabled, onChange: autoArchive => save({ autoArchive }) })))
}

export function RemoteAuthorization({ roster, actions, run, Row, Switch }) {
  const [busy, setBusy] = useState(false)
  if (roster.extras?.schema !== 1) return null
  return h(Row, { label: text('Allow remote permission changes'), hint: text('Computer authorization only. The phone also needs its safety switch and a device unlock. Browser devices remain blocked.') },
    h(Switch, { label: text('Allow remote permission changes'), on: roster.extras.remotePermissions === true, disabled: busy || Boolean(roster.readOnly),
      onChange: remotePermissions => { if (busy || roster.readOnly) return; setBusy(true); void run(actions.extraPhoneSet({ remotePermissions })).finally(() => setBusy(false)) } }))
}

export function DeviceLearning({ entry, actions, run, Switch, readOnly = false }) {
  const [busy, setBusy] = useState(false)
  const saving = useRef(false)
  const label = text('Allow learning proposal approval')
  return h('div', { className: 'bt-set-row', style: { gap: 12 } },
    h('div', { className: 'bt-set-copy' }, h('span', null, label), h('span', { className: 'bt-set-hint' }, text('Allow this device to approve or decline skill and AGENTS.md proposals. Separate from full-message access.'))),
    h(Switch, { label: `${entry.name || entry.kind} · ${label}`, on: entry.learningApproval === true, disabled: busy || readOnly,
      onChange: learningApproval => {
        if (saving.current || readOnly) return
        saving.current = true; setBusy(true)
        void run(Promise.resolve().then(() => actions.extraPhoneSet({ deviceId: entry.id, pairedAt: entry.pairedAt, learningApproval })))
          .finally(() => { saving.current = false; setBusy(false) })
      } }))
}

export function DeviceMessages({ entry, actions, run, Switch, readOnly = false }) {
  const [busy, setBusy] = useState(false)
  return h('div', { className: 'bt-set-row', style: { gap: 12 } },
    h('div', { className: 'bt-set-copy' }, h('span', null, text('Allow full messages')), h('span', { className: 'bt-set-hint' }, text('Includes internal Bot collaboration and redacted model failures. Does not allow more remote actions.'))),
    h(Switch, { label: `${entry.name || entry.kind} · ${text('Allow full messages')}`, on: entry.fullMessages === true, disabled: busy || readOnly,
      onChange: fullMessages => { if (busy || readOnly) return; setBusy(true); void run(actions.extraPhoneSet({ deviceId: entry.id, pairedAt: entry.pairedAt, fullMessages })).finally(() => setBusy(false)) } }))
}
