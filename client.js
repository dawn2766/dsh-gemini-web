// dsh-gemini-web — browser half.
//
// The page edits this machine's account: site address, user name, password.
// The password never comes back from the Host — it is write-only — so the page
// only ever learns whether one is stored.
//
// Saving is also the connection test: the Host logs in with what was saved and
// reports the session it got. A page that merely stored values would let a typo
// survive until the first chat turn, where the error arrives far from its cause.
window.__ModuleLoader__.load({
  id: '@dawn2766/dsh-gemini-web',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Locale namespace this page registers. */
    const NS = 'dsh-gemini-web'
    /** Host route the page calls. Absolute, so a mount prefix cannot move it. */
    const ROUTE = '/__dsh-gemini-web/api'
    /** Above the Host's own login deadline, so it only fires when the Host is stuck. */
    const CALL_TIMEOUT_MS = 65_000
    /**
     * This package's own name.
     *
     * `plugins.bundle.config` is keyed by package name, so this must equal the
     * name in `package.json` and in `cordis.patch.yml`; the config page then lands
     * on this bundle's own card in the Plugins panel.
     */
    const PACKAGE_NAME = '@dawn2766/dsh-gemini-web'
    /** Value for the injected style's data attribute. */
    const SECTION_ID = PACKAGE_NAME

    const zh = {
      title: '配置',
      intro: '站点地址、用户名和密码只保存在本机凭据库，不随插件分发。',
      accountTitle: '账号设置',
      fieldBase: '网站地址',
      fieldBaseHint: '站点根地址，如 https://example.com，需带 http:// 或 https://。',
      fieldBasePlaceholder: 'https://',
      fieldUser: '用户名',
      fieldPassword: '密码',
      fieldPasswordHint: '只保存在本机凭据库，保存后不再显示。',
      fieldPasswordKeep: '留空则保留当前密码',
      save: '保存并连接',
      saving: '连接中…',
      test: '测试连接',
      testing: '连接中…',
      forget: '清除本机账号',
      forgetting: '清除中…',
      retry: '重试',
      loading: '加载中…',
      sessionTitle: '连接状态',
      sessionBadgeLive: '已连接',
      sessionBadgeIdle: '未连接',
      sessionCar: '当前车道',
      sessionNone: '还没有建立会话',
      sessionExpires: '会话有效期',
      planExpires: '套餐到期',
      planLongTerm: '长期有效',
      planUnsubscribed: '未订阅',
      planExpired: '已过期',
      planLeftDays: '剩余 {n} 天',
      planLeftHours: '剩余 {n} 小时',
      planLeftSoon: '不足 1 小时',
      sessionHint: '登录状态会保留并在后台续期，正常情况下只登录一次。',
      carsTitle: '可用车道',
      carsLoad: '查看可用车道',
      carsRefresh: '刷新车道',
      carsLoading: '正在获取可用车道…',
      carsEmpty: '当前没有可用车道。',
      carsCurrent: '当前',
      carsCooldown: '冷却中',
      carsSwitch: '切换',
      carsSwitching: '切换中…',
      carsQuota5h: '5小时',
      carsQuota7d: '7天',
      carsSwitched: '已切换到车道 {car}。',
      carsHint: '手动选择仅切换当前会话车道；如遇限流、配额不足或故障，仍会自动换车。',
      statusOk: '连接正常，模型已可用。',
      modelsHint: '在聊天界面的模型选择器里选择 Gemini-Web 的模型即可使用。',
      limitsTitle: '模型窗口',
      fieldContextWindow: '总窗口（tokens）',
      fieldMaxTokens: '输出窗口（tokens）',
      limitsHint: '总窗口与输出上限用于控制上下文压缩与单次输出预算，默认 400000 / 128000。',
      saveLimits: '保存窗口设置',
      savingLimits: '保存中…',
      limitsSaved: '窗口设置已保存。',
      errBaseRequired: '请填写网站地址',
      errBaseInvalid: '网站地址不正确，需要以 http:// 或 https:// 开头',
      errUserRequired: '请填写用户名',
      errPasswordRequired: '请填写密码',
      errContextWindowInvalid: '总窗口必须是正整数',
      errMaxTokensInvalid: '输出窗口必须是正整数',
      errMaxTokensExceedsWindow: '输出窗口不能大于总窗口',
      errLoginFailed: '连接失败：{reason}',
      errLoginFailedBare: '连接失败',
      errCarsFailed: '获取车道失败：{reason}',
      errCarsFailedBare: '获取车道失败',
      errCarSwitchFailed: '切换车道失败：{reason}',
      errCarSwitchFailedBare: '切换车道失败',
      errCarRequired: '请选择要切换的车道',
      errNotConfigured: '请先填写完整账号',
      errNoCredentials: '本机没有可用的凭据库，账号无法读取或保存',
      errNetwork: '无法连接本机服务',
      errTimeout: '操作超时，请稍后重试',
      errForbidden: '本机服务拒绝了这个请求',
      errGeneric: '操作失败，请重试',
    }

    const en = {
      title: 'Settings',
      intro: 'The site address, user name, and password are kept in this machine\'s credential store, not shipped with the plugin.',
      accountTitle: 'Account',
      fieldBase: 'Site address',
      fieldBaseHint: 'The site root, such as https://example.com, including http:// or https://.',
      fieldBasePlaceholder: 'https://',
      fieldUser: 'User name',
      fieldPassword: 'Password',
      fieldPasswordHint: 'Stored in this machine\'s credential store; never shown again after saving.',
      fieldPasswordKeep: 'Leave blank to keep the current password',
      save: 'Save and connect',
      saving: 'Connecting…',
      test: 'Test connection',
      testing: 'Connecting…',
      forget: 'Clear this machine\'s account',
      forgetting: 'Clearing…',
      retry: 'Retry',
      loading: 'Loading…',
      sessionTitle: 'Connection',
      sessionBadgeLive: 'Connected',
      sessionBadgeIdle: 'Not connected',
      sessionCar: 'Active car',
      sessionNone: 'No session yet',
      sessionExpires: 'Session valid until',
      planExpires: 'Plan expires',
      planLongTerm: 'Long-term',
      planUnsubscribed: 'Not subscribed',
      planExpired: 'Expired',
      planLeftDays: '{n}d left',
      planLeftHours: '{n}h left',
      planLeftSoon: '< 1h left',
      sessionHint: 'The login is kept and refreshed in the background, so it normally happens once.',
      carsTitle: 'Available cars',
      carsLoad: 'View available cars',
      carsRefresh: 'Refresh',
      carsLoading: 'Loading available cars…',
      carsEmpty: 'No available cars right now.',
      carsCurrent: 'Current',
      carsCooldown: 'Cooldown',
      carsSwitch: 'Switch',
      carsSwitching: 'Switching…',
      carsQuota5h: '5h',
      carsQuota7d: '7d',
      carsSwitched: 'Switched to car {car}.',
      carsHint: 'Manual selection only switches the current session car; automatic failover still applies on rate limits, quota exhaustion, or errors.',
      statusOk: 'Connected. The models are ready to use.',
      modelsHint: 'Pick a Gemini-Web model in the chat model selector to start.',
      limitsTitle: 'Model window',
      fieldContextWindow: 'Context window (tokens)',
      fieldMaxTokens: 'Max output tokens',
      limitsHint: 'Context window and output limit control compaction and per-turn output budget (defaults: 400000 / 128000).',
      saveLimits: 'Save window settings',
      savingLimits: 'Saving…',
      limitsSaved: 'Window settings saved.',
      errBaseRequired: 'Enter the site address',
      errBaseInvalid: 'The site address must start with http:// or https://',
      errUserRequired: 'Enter the user name',
      errPasswordRequired: 'Enter the password',
      errContextWindowInvalid: 'Context window must be a positive integer',
      errMaxTokensInvalid: 'Max output tokens must be a positive integer',
      errMaxTokensExceedsWindow: 'Max output tokens cannot exceed context window',
      errLoginFailed: 'Could not connect: {reason}',
      errLoginFailedBare: 'Could not connect',
      errCarsFailed: 'Could not load cars: {reason}',
      errCarsFailedBare: 'Could not load cars',
      errCarSwitchFailed: 'Could not switch car: {reason}',
      errCarSwitchFailedBare: 'Could not switch car',
      errCarRequired: 'Select a car to switch to',
      errNotConfigured: 'Fill in the whole account first',
      errNoCredentials: 'No credential store is available on this machine, so the account cannot be read or saved',
      errNetwork: 'Cannot reach the local service',
      errTimeout: 'Timed out, please try again',
      errForbidden: 'The local service refused the request',
      errGeneric: 'Something went wrong, please try again',
    }

    /** Host error code → locale key. Anything unmapped uses the generic line. */
    const ERROR_KEY = {
      'base-required': 'errBaseRequired',
      'base-invalid': 'errBaseInvalid',
      'user-token-required': 'errUserRequired',
      'password-required': 'errPasswordRequired',
      'context-window-invalid': 'errContextWindowInvalid',
      'max-tokens-invalid': 'errMaxTokensInvalid',
      'max-tokens-exceeds-window': 'errMaxTokensExceedsWindow',
      'login-failed': 'errLoginFailedBare',
      'cars-failed': 'errCarsFailedBare',
      'car-switch-failed': 'errCarSwitchFailedBare',
      'car-required': 'errCarRequired',
      'not-configured': 'errNotConfigured',
      'no-credentials': 'errNoCredentials',
      network: 'errNetwork',
      timeout: 'errTimeout',
      forbidden: 'errForbidden',
      unauthorized: 'errForbidden',
    }

    /** Which form field a Host error names, so it can be marked. */
    const FIELD_OF_CODE = {
      'base-required': 'base',
      'base-invalid': 'base',
      'user-token-required': 'userToken',
      'password-required': 'password',
      'context-window-invalid': 'contextWindow',
      'max-tokens-invalid': 'maxTokens',
      'max-tokens-exceeds-window': 'maxTokens',
    }

    /** Longest upstream failure sentence the page echoes back. */
    const REASON_MAX_CHARS = 200

    const CSS = `
.gmw-page { display: flex; flex-direction: column; gap: 14px; width: 100%; color: var(--dsw-alias-label-primary); }
.gmw-head { display: flex; flex-direction: column; gap: 4px; }
.gmw-title { margin: 0; font-size: 14px; line-height: 20px; font-weight: 500; }
.gmw-intro { margin: 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-secondary); }
.gmw-card {
  display: flex; flex-direction: column; gap: 14px;
  padding: 16px 18px;
  border: 0.5px solid var(--dsw-alias-settings-card-stroke);
  border-radius: var(--dsw-radius-xl);
  background: var(--dsw-alias-settings-card-fill);
}
.gmw-cardHead { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.gmw-cardTitle { margin: 0; font-size: 13px; line-height: 20px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.gmw-grid2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 16px; }
@media (max-width: 560px) { .gmw-grid2 { grid-template-columns: minmax(0, 1fr); } }
.gmw-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.gmw-label { font-size: 13px; line-height: 20px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.gmw-input {
  box-sizing: border-box; width: 100%;
  height: 34px; padding: 0 10px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-size: 13px; line-height: 32px;
  font-family: inherit;
  transition: border-color 120ms ease, box-shadow 120ms ease;
}
@media (pointer: coarse) { .gmw-input { font-size: 16px; } }
.gmw-input::placeholder { color: var(--dsw-alias-label-tertiary); }
.gmw-input:focus {
  outline: none;
  border-color: var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)) 22%, transparent);
}
.gmw-input[aria-invalid="true"] { border-color: var(--dsw-alias-state-error-primary); box-shadow: none; }
.gmw-input:disabled { opacity: 0.6; color: var(--dsw-alias-label-tertiary); cursor: default; }
.gmw-hint { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.gmw-actions {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  padding-top: 12px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.gmw-btn {
  display: inline-flex; align-items: center; justify-content: center;
  height: 32px; padding: 0 14px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-size: 13px; line-height: 20px;
  font-family: inherit; cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}
.gmw-btn:disabled { opacity: 0.45; cursor: default; }
@media (hover: hover) { .gmw-btn:not(:disabled):hover { background: var(--dsw-alias-interactive-bg-hover); } }
.gmw-btn:focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
.gmw-btnPrimary {
  border-color: transparent;
  background: var(--dsw-alias-button-primary-fill);
  /* The label on a filled primary button; --dsw-alias-button-primary-label does
     not exist, which rendered this button as an unreadable white-on-white. */
  color: var(--dsw-alias-label-primary-foreground);
  font-weight: 500;
}
@media (hover: hover) { .gmw-btnPrimary:not(:disabled):hover { background: var(--dsw-alias-button-primary-hover); } }
.gmw-btnDanger {
  margin-inline-start: auto;
  border-color: transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
}
@media (hover: hover) {
  .gmw-btnDanger:not(:disabled):hover {
    background: var(--dsw-alias-interactive-bg-hover-danger);
    color: var(--dsw-alias-state-error-primary);
  }
}
.gmw-banner {
  margin: 0; padding: 8px 12px;
  border-radius: var(--dsw-radius-md);
  border: 0.5px solid var(--dsw-alias-border-l2);
  font-size: 13px; line-height: 20px;
}
.gmw-banner[data-tone="ok"] {
  color: var(--dsw-alias-state-success-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 30%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 8%, transparent);
}
.gmw-banner[data-tone="error"] {
  color: var(--dsw-alias-state-error-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 30%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent);
}
.gmw-error { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-error-primary); }
.gmw-pill {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 2px 10px;
  border-radius: 999px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-base);
  font-size: 12px; line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.gmw-pill[data-live="true"] {
  color: var(--dsw-alias-state-success-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 35%, transparent);
}
.gmw-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-alias-label-tertiary); flex: none; }
.gmw-dot[data-live="true"] { background: var(--dsw-alias-state-success-primary); }
.gmw-facts { display: flex; flex-direction: column; margin: 0; }
.gmw-fact {
  display: flex; align-items: center; justify-content: space-between; gap: 16px;
  padding: 8px 0;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  font-size: 13px; line-height: 20px;
}
.gmw-factLabel { color: var(--dsw-alias-label-secondary); flex: none; }
.gmw-factVal { font-variant-numeric: tabular-nums; text-align: end; overflow-wrap: anywhere; }
.gmw-code {
  padding: 2px 6px;
  border-radius: var(--dsw-radius-sm, 4px);
  background: var(--dsw-alias-bg-module-platform);
  font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
}
.gmw-carsSection {
  display: flex; flex-direction: column; gap: 10px;
  padding-top: 12px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.gmw-carsHead { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.gmw-carsTitle { font-size: 12px; line-height: 18px; font-weight: 500; color: var(--dsw-alias-label-secondary); }
.gmw-btnSmall { height: 26px; padding: 0 10px; font-size: 12px; line-height: 18px; }
.gmw-carList { display: flex; flex-direction: column; gap: 6px; max-height: 220px; overflow-y: auto; }
.gmw-carRow {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 8px 10px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-base);
}
.gmw-carRow[data-active="true"] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 35%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 6%, var(--dsw-alias-bg-base));
}
.gmw-carInfo { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
.gmw-carMeta { display: flex; align-items: center; gap: 10px; flex: none; }
.gmw-carQuota { font-size: 12px; line-height: 18px; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-secondary); }
.gmw-carTag {
  display: inline-flex; align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  font-size: 11px; line-height: 16px;
  color: var(--dsw-alias-label-secondary);
}
.gmw-carTag[data-tone="active"] {
  color: var(--dsw-alias-state-success-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 35%, transparent);
}
.gmw-carTag[data-tone="warn"] {
  color: var(--dsw-alias-state-warning-primary, #d97706);
  border-color: color-mix(in srgb, var(--dsw-alias-state-warning-primary, #d97706) 35%, transparent);
}
.gmw-carTag[data-tone="error"] {
  color: var(--dsw-alias-state-error-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 35%, transparent);
}
.gmw-planVal { display: inline-flex; align-items: center; justify-content: flex-end; gap: 6px; flex-wrap: wrap; }
`

    /**
     * Call the Host route.
     *
     * A non-2xx answer carries the Host's own verdict in its body, and that
     * outranks anything inferred from the status, so the body is read first.
     * @param {Record<string, unknown>} body - operation and its input.
     * @param {AbortSignal} [outer] - cancellation from the page unmounting.
     * @returns {Promise<Record<string, any>>} the parsed answer.
     */
    async function callHost(body, outer) {
      const timeout = AbortSignal.timeout(CALL_TIMEOUT_MS)
      const signal = outer === undefined
        ? timeout
        : typeof AbortSignal.any === 'function' ? AbortSignal.any([outer, timeout]) : outer
      let response
      try {
        response = await fetch(ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(body),
          signal,
        })
      } catch (error) {
        const name = error?.name
        if (name === 'TimeoutError' || name === 'AbortError') {
          return { ok: false, error: outer?.aborted === true ? 'cancelled' : 'timeout' }
        }
        return { ok: false, error: 'network' }
      }
      let parsed
      try {
        parsed = await response.json()
      } catch {
        if (outer?.aborted === true) return { ok: false, error: 'cancelled' }
        if (response.status === 503) return { ok: false, error: 'no-credentials' }
        if (response.status === 401 || response.status === 403) return { ok: false, error: 'forbidden' }
        return { ok: false, error: 'network' }
      }
      if (parsed === null || typeof parsed !== 'object') return { ok: false, error: 'network' }
      return parsed
    }

    /** Only the fields the page renders are kept; a Host must not fill the page with state. */
    const pickState = (body) => ({
      base: typeof body.base === 'string' ? body.base : '',
      userToken: typeof body.userToken === 'string' ? body.userToken : '',
      hasPassword: body.hasPassword === true,
      configured: body.configured === true,
      contextWindow: typeof body.contextWindow === 'number' && Number.isSafeInteger(body.contextWindow) && body.contextWindow > 0 ? body.contextWindow : 400_000,
      maxTokens: typeof body.maxTokens === 'number' && Number.isSafeInteger(body.maxTokens) && body.maxTokens > 0 ? body.maxTokens : 128_000,
      session: body.session !== null && typeof body.session === 'object' ? body.session : { live: false },
      plan: body.plan !== null && typeof body.plan === 'object' ? body.plan : undefined,
    })

    /** One labelled text field. */
    function Field({ id, label, hint, error, ...input }) {
      const hintId = hint === undefined ? undefined : `${id}-hint`
      const errorId = error === undefined ? undefined : `${id}-error`
      return h('div', { className: 'gmw-field' },
        h('label', { className: 'gmw-label', htmlFor: id }, label),
        h('input', {
          id,
          className: 'gmw-input',
          'aria-invalid': error === undefined ? undefined : 'true',
          'aria-describedby': [hintId, errorId].filter(Boolean).join(' ') || undefined,
          ...input,
        }),
        error === undefined ? null : h('p', { className: 'gmw-error', id: errorId, role: 'alert' }, error),
        hint === undefined ? null : h('p', { className: 'gmw-hint', id: hintId }, hint),
      )
    }

    /** Format compact quota text for one car row. */
    function carQuotaText(t, car) {
      const parts = []
      if (typeof car.fiveHourRemaining === 'number') parts.push(`${t('carsQuota5h')} ${car.fiveHourRemaining}%`)
      if (typeof car.weeklyRemaining === 'number') parts.push(`${t('carsQuota7d')} ${car.weeklyRemaining}%`)
      return parts.join(' · ')
    }

    /** Format Gemini subscription expiry and remaining-time badge. */
    function planDisplay(t, plan, now) {
      if (plan.isLongTerm === true) return { text: t('planLongTerm'), badge: undefined, tone: 'active' }
      if (typeof plan.expireTime === 'string' && plan.expireTime.length > 0) {
        const ms = Date.parse(plan.expireTime.replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})$/, '$1T$2'))
        if (!Number.isFinite(ms)) {
          return { text: plan.expireTime, badge: plan.active === false ? t('planExpired') : undefined, tone: plan.active === false ? 'error' : undefined }
        }
        const text = new Date(ms).toLocaleString()
        const diff = ms - now
        if (diff <= 0 || plan.active === false) return { text, badge: t('planExpired'), tone: 'error' }
        if (diff < 3_600_000) return { text, badge: t('planLeftSoon'), tone: 'warn' }
        if (diff < 86_400_000) return { text, badge: t('planLeftHours').replace('{n}', String(Math.floor(diff / 3_600_000))), tone: 'warn' }
        const days = Math.floor(diff / 86_400_000)
        return { text, badge: t('planLeftDays').replace('{n}', String(days)), tone: days <= 3 ? 'warn' : 'active' }
      }
      return { text: t('planUnsubscribed'), badge: undefined, tone: 'error' }
    }

    /** The session card: whether a login is held, until when, plan expiry, and available cars. */
    function SessionCard({ t, state, cars, carsLoading, switchingCar, carsErrorText, carsNotice, disabled, onLoadCars, onSelectCar }) {
      const session = state?.session
      // A held session that has already passed its expiry is not live, whatever
      // the Host said when the page last read it.
      const live = session?.live === true && !(typeof session.expires === 'number' && session.expires <= Date.now())
      const configured = state?.configured === true
      const now = Date.now()
      const plan = state?.plan
      const planView = plan === undefined ? undefined : planDisplay(t, plan, now)
      return h('div', { className: 'gmw-card' },
        h('div', { className: 'gmw-cardHead' },
          h('div', { className: 'gmw-cardTitle' }, t('sessionTitle')),
          h('span', { className: 'gmw-pill', 'data-live': String(live) },
            h('span', { className: 'gmw-dot', 'data-live': String(live) }),
            live ? t('sessionBadgeLive') : t('sessionBadgeIdle'),
          ),
        ),
        live ? null : h('p', { className: 'gmw-intro' }, t('sessionNone')),
        live || planView !== undefined
          ? h('dl', { className: 'gmw-facts' },
              live
                ? h('div', { className: 'gmw-fact' },
                    h('dt', { className: 'gmw-factLabel' }, t('sessionCar')),
                    h('dd', { className: 'gmw-factVal' }, h('code', { className: 'gmw-code' }, session.car ?? '—')),
                  )
                : null,
              live && typeof session.expires === 'number'
                ? h('div', { className: 'gmw-fact' },
                    h('dt', { className: 'gmw-factLabel' }, t('sessionExpires')),
                    h('dd', { className: 'gmw-factVal' }, new Date(session.expires).toLocaleString()),
                  )
                : null,
              planView !== undefined
                ? h('div', { className: 'gmw-fact' },
                    h('dt', { className: 'gmw-factLabel' }, t('planExpires')),
                    h('dd', { className: 'gmw-factVal gmw-planVal' },
                      plan.tier ? h('span', { className: 'gmw-carTag' }, plan.tier) : null,
                      h('span', null, planView.text),
                      planView.badge ? h('span', { className: 'gmw-carTag', 'data-tone': planView.tone }, planView.badge) : null,
                    ),
                  )
                : null,
            )
          : null,
        h('p', { className: 'gmw-hint' }, t('sessionHint')),
        configured
          ? h('div', { className: 'gmw-carsSection' },
              h('div', { className: 'gmw-carsHead' },
                h('span', { className: 'gmw-carsTitle' },
                  Array.isArray(cars) ? `${t('carsTitle')} (${cars.length})` : t('carsTitle'),
                ),
                h('button', {
                  type: 'button',
                  className: 'gmw-btn gmw-btnSmall',
                  disabled: disabled || carsLoading || switchingCar !== undefined,
                  onClick: onLoadCars,
                }, carsLoading ? t('carsLoading') : (Array.isArray(cars) ? t('carsRefresh') : t('carsLoad'))),
              ),
              carsErrorText === undefined ? null : h('p', { className: 'gmw-banner', 'data-tone': 'error', role: 'alert' }, carsErrorText),
              carsNotice === undefined ? null : h('p', { className: 'gmw-banner', 'data-tone': 'ok', role: 'status' }, t('carsSwitched').replace('{car}', carsNotice)),
              Array.isArray(cars)
                ? (cars.length === 0
                    ? h('p', { className: 'gmw-hint' }, t('carsEmpty'))
                    : h('div', { className: 'gmw-carList', role: 'list' },
                        ...cars.map((car) => {
                          const active = live && session?.car === car.carId
                          const cooling = typeof car.cooldownUntil === 'number' && car.cooldownUntil > now
                          const coolLeftSec = cooling ? Math.max(1, Math.ceil((car.cooldownUntil - now) / 1000)) : 0
                          const coolLabel = cooling
                            ? `${t('carsCooldown')} (${coolLeftSec < 60 ? `${coolLeftSec}s` : `${Math.ceil(coolLeftSec / 60)}m`})`
                            : null
                          const quota = carQuotaText(t, car)
                          const isSwitching = switchingCar === car.carId
                          return h('div', { key: car.carId, className: 'gmw-carRow', role: 'listitem', 'data-active': String(active) },
                            h('div', { className: 'gmw-carInfo' },
                              h('code', { className: 'gmw-code' }, car.carId),
                              active ? h('span', { className: 'gmw-carTag', 'data-tone': 'active' }, t('carsCurrent')) : null,
                              coolLabel ? h('span', { className: 'gmw-carTag' }, coolLabel) : null,
                            ),
                            h('div', { className: 'gmw-carMeta' },
                              quota.length > 0 ? h('span', { className: 'gmw-carQuota' }, quota) : null,
                              active
                                ? null
                                : h('button', {
                                    type: 'button',
                                    className: 'gmw-btn gmw-btnSmall',
                                    disabled: disabled || carsLoading || switchingCar !== undefined,
                                    onClick: () => onSelectCar(car.carId),
                                  }, isSwitching ? t('carsSwitching') : t('carsSwitch')),
                            ),
                          )
                        }),
                      ))
                : null,
              h('p', { className: 'gmw-hint' }, t('carsHint')),
            )
          : null,
      )
    }

    /**
     * The page.
     *
     * The password field starts empty and is only sent when the user types one:
     * the Host keeps the stored secret on a blank, so editing the address alone
     * cannot silently clear the password.
     */
    function GeminiWebPage({ t }) {
      const [state, setState] = React.useState(undefined)
      const [base, setBase] = React.useState('')
      const [userToken, setUserToken] = React.useState('')
      const [password, setPassword] = React.useState('')
      const [contextWindow, setContextWindow] = React.useState('400000')
      const [maxTokens, setMaxTokens] = React.useState('128000')
      const [busy, setBusy] = React.useState(undefined)
      const [error, setError] = React.useState(undefined)
      const [notice, setNotice] = React.useState(undefined)
      const [limitsError, setLimitsError] = React.useState(undefined)
      const [limitsNotice, setLimitsNotice] = React.useState(undefined)
      const [loadFailure, setLoadFailure] = React.useState(undefined)
      const [cars, setCars] = React.useState(undefined)
      const [carsLoading, setCarsLoading] = React.useState(false)
      const [switchingCar, setSwitchingCar] = React.useState(undefined)
      const [carsError, setCarsError] = React.useState(undefined)
      const [carsNotice, setCarsNotice] = React.useState(undefined)
      // A ref, not the `busy` state: two clicks land in the same tick, before any
      // re-render can disable the button, and each would start a full login.
      const busyRef = React.useRef(false)
      const switchingCarRef = React.useRef(false)
      const carsLoadedRef = React.useRef(false)
      const planLoadedRef = React.useRef(false)
      const accountDirtyRef = React.useRef(false)
      const limitsDirtyRef = React.useRef(false)
      const loadRef = React.useRef(undefined)
      const carsLoadRef = React.useRef(undefined)
      const planLoadRef = React.useRef(undefined)
      const aliveRef = React.useRef(true)

      /** Put the Host's answer on the page without clobbering unrelated unsaved form inputs. */
      const adopt = React.useCallback((body, scope = 'all') => {
        if (body?.ok !== true) return false
        const next = pickState(body)
        setState(next)
        const mode = scope
        if (mode === 'all' || mode === 'account') {
          setBase(next.base)
          setUserToken(next.userToken)
          setPassword('')
          accountDirtyRef.current = false
        }
        if (mode === 'all' || mode === 'limits') {
          setContextWindow(String(next.contextWindow))
          setMaxTokens(String(next.maxTokens))
          limitsDirtyRef.current = false
        }
        return true
      }, [])

      /** Fetch currently available cars from the Host without blocking account edits. */
      const loadCars = React.useCallback(async () => {
        carsLoadRef.current?.abort()
        const controller = new AbortController()
        carsLoadRef.current = controller
        setCarsLoading(true)
        setCarsError(undefined)
        try {
          const body = await callHost({ op: 'listCars' }, controller.signal)
          if (!aliveRef.current || body.error === 'cancelled') return
          if (body.ok !== true) {
            setCarsError(body)
            return
          }
          adopt(body, 'none')
          if (Array.isArray(body.cars)) {
            setCars(body.cars.filter((car) => car && typeof car.carId === 'string'))
            carsLoadedRef.current = true
          }
        } finally {
          if (aliveRef.current && carsLoadRef.current === controller) setCarsLoading(false)
        }
      }, [adopt])

      /** Fetch Gemini subscription expiry silently when not already populated. */
      const loadPlan = React.useCallback(async () => {
        planLoadRef.current?.abort()
        const controller = new AbortController()
        planLoadRef.current = controller
        const body = await callHost({ op: 'plan' }, controller.signal)
        if (!aliveRef.current || body.error === 'cancelled') return
        planLoadedRef.current = true
        if (body.ok === true) {
          adopt(body, 'none')
        }
      }, [adopt])

      /** Re-read the Host's view of this machine. */
      const load = React.useCallback(async (preserveDirty = false) => {
        loadRef.current?.abort()
        const controller = new AbortController()
        loadRef.current = controller
        const body = await callHost({ op: 'read' }, controller.signal)
        if (!aliveRef.current || body.error === 'cancelled') return
        if (body.ok !== true) {
          if (!preserveDirty) setLoadFailure(body.error ?? 'network')
          return
        }
        setLoadFailure(undefined)
        const scope = !preserveDirty
          ? 'all'
          : (accountDirtyRef.current && limitsDirtyRef.current)
              ? 'none'
              : accountDirtyRef.current
                ? 'limits'
                : limitsDirtyRef.current
                  ? 'account'
                  : 'all'
        adopt(body, scope)
        const live = body.session?.live === true && !(typeof body.session?.expires === 'number' && body.session.expires <= Date.now())
        if (body.configured === true && live && !carsLoadedRef.current) {
          void loadCars()
        } else if (body.configured === true && body.plan === undefined && !planLoadedRef.current) {
          void loadPlan()
        }
      }, [adopt, loadCars, loadPlan])

      React.useEffect(() => {
        aliveRef.current = true
        void load(false)
        // Coming back to the tab is when a background refresh or an expiry has
        // most likely happened; re-reading is one cheap request.
        const onVisible = () => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          if (busyRef.current || switchingCarRef.current) return
          void load(true)
        }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
        return () => {
          aliveRef.current = false
          loadRef.current?.abort()
          carsLoadRef.current?.abort()
          planLoadRef.current?.abort()
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
        }
      }, [load])

      /** Run one Host operation with the shared busy/error handling. */
      const run = async (operation, payload, onOk, onErr) => {
        if (busyRef.current || switchingCarRef.current) return
        loadRef.current?.abort()
        carsLoadRef.current?.abort()
        planLoadRef.current?.abort()
        busyRef.current = true
        setBusy(operation)
        if (onErr === undefined) {
          setError(undefined)
          setNotice(undefined)
        } else {
          setLimitsError(undefined)
          setLimitsNotice(undefined)
        }
        try {
          const body = await callHost({ op: operation, ...payload })
          if (!aliveRef.current) return
          if (body.ok !== true) {
            // The Host persists the account and drops the session before it tries
            // to log in, so a failed save still changes this machine's state. Its
            // answer carries that state; dropping it left the page showing a green
            // "connected" session and an unreachable "test" button.
            if (typeof body.configured === 'boolean') {
              setState(pickState(body))
              setPassword('')
              if (operation === 'save') {
                setCars(undefined)
                setCarsNotice(undefined)
                setCarsError(undefined)
                carsLoadedRef.current = false
                planLoadedRef.current = false
              }
            }
            ;(onErr ?? setError)(body)
            return
          }
          adopt(body, operation === 'saveLimits' ? 'limits' : operation === 'test' ? 'none' : 'account')
          onOk?.()
        } finally {
          busyRef.current = false
          if (aliveRef.current) setBusy(undefined)
        }
      }

      const selectCar = async (carId) => {
        if (switchingCarRef.current || busyRef.current) return
        loadRef.current?.abort()
        carsLoadRef.current?.abort()
        planLoadRef.current?.abort()
        switchingCarRef.current = true
        setSwitchingCar(carId)
        setCarsError(undefined)
        setCarsNotice(undefined)
        try {
          const body = await callHost({ op: 'selectCar', carId })
          if (!aliveRef.current) return
          if (body.ok !== true) {
            if (typeof body.configured === 'boolean') setState(pickState(body))
            setCarsError(body)
            return
          }
          adopt(body, 'none')
          setCars((prev) => Array.isArray(prev)
            ? prev.map((car) => (car.carId === carId ? { ...car, cooldownUntil: null } : car))
            : prev)
          setCarsNotice(carId)
        } finally {
          switchingCarRef.current = false
          if (aliveRef.current) setSwitchingCar(undefined)
        }
      }

      const submit = (event) => {
        event.preventDefault()
        // The Host validates too; this only saves a round trip on the obvious,
        // in the same order the Host reports them.
        if (base.trim().length === 0) { setError({ error: 'base-required', field: 'base' }); setNotice(undefined); return }
        if (!/^https?:\/\//i.test(base.trim())) { setError({ error: 'base-invalid', field: 'base' }); setNotice(undefined); return }
        if (userToken.trim().length === 0) { setError({ error: 'user-token-required', field: 'userToken' }); setNotice(undefined); return }
        if (password.length === 0 && state?.hasPassword !== true) { setError({ error: 'password-required', field: 'password' }); setNotice(undefined); return }
        void run('save', { base, userToken, password }, () => {
          setNotice('statusOk')
          setCarsNotice(undefined)
          void loadCars()
        })
      }

      const submitLimits = (event) => {
        event.preventDefault()
        const cw = /^\d+$/.test(contextWindow.trim()) ? Number(contextWindow.trim()) : NaN
        if (!Number.isSafeInteger(cw) || cw <= 0) { setLimitsError({ error: 'context-window-invalid', field: 'contextWindow' }); setLimitsNotice(undefined); return }
        const mt = /^\d+$/.test(maxTokens.trim()) ? Number(maxTokens.trim()) : NaN
        if (!Number.isSafeInteger(mt) || mt <= 0) { setLimitsError({ error: 'max-tokens-invalid', field: 'maxTokens' }); setLimitsNotice(undefined); return }
        if (mt > cw) { setLimitsError({ error: 'max-tokens-exceeds-window', field: 'maxTokens' }); setLimitsNotice(undefined); return }
        void run('saveLimits', { contextWindow: cw, maxTokens: mt }, () => setLimitsNotice('limitsSaved'), setLimitsError)
      }

      const errorText = (body) => {
        if (body === undefined) return undefined
        const key = ERROR_KEY[body.error]
        // The Host's own sentence carries the site's reason (a wrong password,
        // a refused car), which is far more useful than a generic line.
        const reasonKey = body.error === 'login-failed'
          ? 'errLoginFailed'
          : body.error === 'cars-failed'
            ? 'errCarsFailed'
            : body.error === 'car-switch-failed'
              ? 'errCarSwitchFailed'
              : undefined
        if (reasonKey !== undefined && typeof body.message === 'string') {
          const reason = body.message.replace(/\s+/g, ' ').trim().slice(0, REASON_MAX_CHARS)
          if (reason.length > 0) return t(reasonKey).replace('{reason}', reason)
        }
        return key === undefined ? t('errGeneric') : t(key)
      }
      const fieldError = (field) => (error !== undefined && FIELD_OF_CODE[error.error] === field ? errorText(error) : undefined)
      const formError = error === undefined || FIELD_OF_CODE[error.error] !== undefined ? undefined : errorText(error)
      const limitsFieldError = (field) => (limitsError !== undefined && FIELD_OF_CODE[limitsError.error] === field ? errorText(limitsError) : undefined)
      const limitsFormError = limitsError === undefined || FIELD_OF_CODE[limitsError.error] !== undefined ? undefined : errorText(limitsError)

      if (loadFailure !== undefined) {
        return h('div', { className: 'gmw-page' },
          h('div', { className: 'gmw-head' }, h('h2', { className: 'gmw-title' }, t('title'))),
          h('div', { className: 'gmw-card' },
            h('p', { className: 'gmw-banner', 'data-tone': 'error', role: 'alert' }, t(ERROR_KEY[loadFailure] ?? 'errGeneric')),
            h('div', { className: 'gmw-actions' }, h('button', {
              type: 'button', className: 'gmw-btn', onClick: () => { setLoadFailure(undefined); void load() },
            }, t('retry'))),
          ),
        )
      }
      if (state === undefined) {
        return h('div', { className: 'gmw-page' },
          h('div', { className: 'gmw-head' }, h('h2', { className: 'gmw-title' }, t('title'))),
          h('div', { className: 'gmw-card' },
            h('p', { className: 'gmw-hint', role: 'status' }, t('loading')),
          ),
        )
      }

      const configured = state.configured === true
      return h('div', { className: 'gmw-page' },
        h('div', { className: 'gmw-head' },
          h('h2', { className: 'gmw-title' }, t('title')),
          h('p', { className: 'gmw-intro' }, t('intro')),
        ),
        h(SessionCard, {
          t,
          state,
          cars,
          carsLoading,
          switchingCar,
          carsErrorText: errorText(carsError),
          carsNotice,
          disabled: busy !== undefined,
          onLoadCars: () => { setCarsNotice(undefined); void loadCars() },
          onSelectCar: (carId) => void selectCar(carId),
        }),
        // Native URL validation would fire its own untranslated bubble before the
        // page's own messages could, so the form is validated here instead.
        h('form', { className: 'gmw-card', onSubmit: submit, noValidate: true },
          h('div', { className: 'gmw-cardTitle' }, t('accountTitle')),
          h(Field, {
            id: 'gmw-base', label: t('fieldBase'), hint: t('fieldBaseHint'),
            error: fieldError('base'), type: 'url', value: base, disabled: busy !== undefined,
            placeholder: t('fieldBasePlaceholder'),
            autoComplete: 'off', spellCheck: false,
            onChange: (event) => { accountDirtyRef.current = true; setBase(event.target.value) },
          }),
          h('div', { className: 'gmw-grid2' },
            h(Field, {
              id: 'gmw-user', label: t('fieldUser'),
              error: fieldError('userToken'), type: 'text', value: userToken, disabled: busy !== undefined,
              autoComplete: 'username', spellCheck: false,
              onChange: (event) => { accountDirtyRef.current = true; setUserToken(event.target.value) },
            }),
            h(Field, {
              id: 'gmw-password', label: t('fieldPassword'),
              hint: state.hasPassword === true ? t('fieldPasswordKeep') : t('fieldPasswordHint'),
              error: fieldError('password'), type: 'password', value: password, disabled: busy !== undefined,
              autoComplete: 'current-password',
              placeholder: state.hasPassword === true ? '••••••••' : undefined,
              onChange: (event) => { accountDirtyRef.current = true; setPassword(event.target.value) },
            }),
          ),
          formError === undefined ? null : h('p', { className: 'gmw-banner', 'data-tone': 'error', role: 'alert' }, formError),
          notice === undefined ? null : h('p', { className: 'gmw-banner', 'data-tone': 'ok', role: 'status' }, t(notice)),
          h('div', { className: 'gmw-actions' },
            h('button', {
              type: 'submit', className: 'gmw-btn gmw-btnPrimary', disabled: busy !== undefined || switchingCar !== undefined,
            }, busy === 'save' ? t('saving') : t('save')),
            h('button', {
              type: 'button', className: 'gmw-btn', disabled: busy !== undefined || switchingCar !== undefined || !configured,
              onClick: () => void run('test', {}, () => {
                setNotice('statusOk')
                setCarsNotice(undefined)
                void loadCars()
              }),
            }, busy === 'test' ? t('testing') : t('test')),
            configured
              ? h('button', {
                  type: 'button', className: 'gmw-btn gmw-btnDanger', disabled: busy !== undefined || switchingCar !== undefined,
                  onClick: () => void run('forget', {}, () => {
                    carsLoadRef.current?.abort()
                    planLoadRef.current?.abort()
                    carsLoadedRef.current = false
                    planLoadedRef.current = false
                    setCars(undefined)
                    setCarsError(undefined)
                    setCarsNotice(undefined)
                  }),
                }, busy === 'forget' ? t('forgetting') : t('forget'))
              : null,
          ),
        ),
        h('form', { className: 'gmw-card', onSubmit: submitLimits, noValidate: true },
          h('div', { className: 'gmw-cardTitle' }, t('limitsTitle')),
          h('div', { className: 'gmw-grid2' },
            h(Field, {
              id: 'gmw-context-window', label: t('fieldContextWindow'),
              error: limitsFieldError('contextWindow'), type: 'number', min: 1, step: 1,
              value: contextWindow, disabled: busy !== undefined,
              onChange: (event) => { limitsDirtyRef.current = true; setContextWindow(event.target.value) },
            }),
            h(Field, {
              id: 'gmw-max-tokens', label: t('fieldMaxTokens'),
              error: limitsFieldError('maxTokens'), type: 'number', min: 1, step: 1,
              value: maxTokens, disabled: busy !== undefined,
              onChange: (event) => { limitsDirtyRef.current = true; setMaxTokens(event.target.value) },
            }),
          ),
          h('p', { className: 'gmw-hint' }, t('limitsHint')),
          limitsFormError === undefined ? null : h('p', { className: 'gmw-banner', 'data-tone': 'error', role: 'alert' }, limitsFormError),
          limitsNotice === undefined ? null : h('p', { className: 'gmw-banner', 'data-tone': 'ok', role: 'status' }, t(limitsNotice)),
          h('div', { className: 'gmw-actions' },
            h('button', {
              type: 'submit', className: 'gmw-btn gmw-btnPrimary', disabled: busy !== undefined || switchingCar !== undefined,
            }, busy === 'saveLimits' ? t('savingLimits') : t('saveLimits')),
          ),
        ),
        h('p', { className: 'gmw-hint' }, t('modelsHint')),
      )
    }

    /**
     * This bundle's configuration page, on its own card in the Plugins panel.
     *
     * `plugins.bundle.config` is the slot the plugin manager owns for exactly
     * this: it is keyed by package name, sits under the description inside a
     * ready-made `data-plugin-config` container, and marks the bundle as one that
     * has configuration. The page draws no container of its own because the slot
     * already supplies one.
     */
    function PluginSettingsSection({ t }) {
      return h(GeminiWebPage, { t })
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(
          () => ctx.locale.register(NS, { zh, en }),
          'dsh-gemini-web: dictionaries',
        )
        const t = ctx.locale.bind(NS)
        ctx.effect(() => {
          const style = document.createElement('style')
          style.setAttribute('data-plugin', SECTION_ID)
          style.textContent = CSS
          ;(document.head || document.documentElement).appendChild(style)
          return () => { style.remove() }
        }, 'dsh-gemini-web: styles')
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: PACKAGE_NAME,
          locale: NS,
          inject: () => ({ t }),
        }, PluginSettingsSection))
      },
    }
  },
})
