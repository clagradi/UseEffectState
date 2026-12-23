# Vite + React playground

A standalone demo app for `@clagradi/effect-runtime`. It runs in `StrictMode` and uses a
simulated API (random latency, `AbortSignal` support, optional failures) with a live network log,
so you can see exactly which requests get aborted.

## Run locally

```bash
cd examples/vite-react
npm install
npm run dev
```

`npm install` takes `@clagradi/effect-runtime` from npm. Inside this repository, `npm run dev`
then serves the library **source** (`../../src`) through a Vite alias, so library edits show up
immediately; `npm run build` always uses the installed package. To build against unreleased
changes, run the consumer smoke test from the repository root: it installs the packed tarball
in a temporary copy and builds the app, leaving this folder unchanged.

```bash
npm run smoke:consumer
```

## Demos

- **Race lab**: naive `useEffect` + `useState` vs `useEffectState` with out-of-order responses.
- **useEffectState**: select a profile, then choose **Slow refresh** to trigger a 1.5 second
  timeout on a 3 second request. The previous profile remains visible. Try **Retry** to
  recover or **Cancel** to stop a pending request without an error.
- **Debounced search**: `await sleep(300)` + `enabled` + `placeholderData` + `keepPreviousData` (+ `isPlaceholderData`).
- **Polling loop**: `useEffectTask` with a `for (;;)` loop, `commit()` and `sleep()`.
- **useEvent**: an interval created once that always sees the latest state.
- **onCleanup**: subscribe / unsubscribe per room, LIFO cleanups.

## Notes

- This folder is not published to npm (the root package ships only `dist/`).
- CI installs the packed tarball in a temporary copy and runs `typecheck` + `build` to verify the consumer path.
