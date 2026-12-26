# 7. State, and answers that come too late

Accepted, December 2026.

## Context

Three stores and three hooks each kept their own files, progress, errors and results, and each had
another way to drop an answer that came after the user went on. Some had none.

## Decision

- A store holds the state of one dashboard, and `src/store/logStore.ts` has what all of them share.
  Progress, the message and the open dashboard are in `appStore`, once.
- Only `src/session` changes what is loaded. Each import, cancel and clear has a number, and so has
  each change to a kind's logs or filters. An answer is used if its number is still the last one.
- The engine has the last word on what is loaded. If a cancel comes too late, the page shows the
  logs, because the engine has them.
- If a browser parser or one of its committed shards crashes, the engine notifies the session
  of the lost logs. The session clears that dashboard, invalidates pending reports and warns
  the user. The replacement parser starts with no duplicate claims. An intentional clear never
  produces a crash warning.
- The theme is a preference. It moved from `pm2-analyzer-filters` to `log-analyzer-preferences`; the
  old place is still read, so nobody loses the setting.

## Consequences

Components read state and call the session. They hold no copies of either.
