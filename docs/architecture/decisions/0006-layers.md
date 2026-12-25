# 6. Layers of the page

Accepted, December 2026.

## Context

`utils` imported stores and workers, `export` imported components, the shared UI parts imported the
app's shell, and stores and domain modules imported each other. Nothing could be read or tested
without the rest.

## Decision

A module of `src` may import from its own folder and from the ones above it in this list:

| Folder | What it owns |
|---|---|
| `utils` | things that know nothing about this app |
| `preferences` | how the user wants numbers and dates, and formatting them |
| `logs` | what all kinds of logs share: their names, archives, order |
| `pm2`, `mongo`, `nginx` | one kind each: its report and filters, and how they read |
| `wasm` | the cores and the calls into them |
| `workers` | what runs in Web Workers, and the calls between threads |
| `engine` | loading logs and reporting on them |
| `store` | what the page shows. State only: no work, no messages |
| `session` | what the user can do: import, cancel, filter, look at details |
| `export` | Excel files |
| `components/ui`, `components/charts` | parts that know no kind of log |
| `components/{pm2,mongo,nginx}` | one dashboard each, which do not know each other |
| `components/shell` | the frame around the dashboards |

- `components/{pm2,mongo,nginx}/dashboard.ts` describes a dashboard, and
  `components/shell/dashboards.ts` lists them. The shell reads these and does not know the kinds.
- No module of a worker may load `preferences`, `store` or `components`: a worker has no page.
- No cycles between modules, not even of types.

`pnpm check:architecture` fails when one of these is broken. `pnpm lint` runs it.

## Consequences

If something is needed on two sides of a line, it moves up the table. A line in the check that
allows an exception needs a reason next to it.
