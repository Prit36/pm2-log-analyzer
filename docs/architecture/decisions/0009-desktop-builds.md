# 9. Windows desktop builds

The local build uses the processor features available to Rust on this machine. That enables
optimized byte searches and checksums, but the executable can require instructions unavailable
on another computer. Replacing the local defaults would change performance for existing users.

Use `pnpm build:exe:portable` when distributing the app. Its Cargo alias adds an explicit
`x86-64` CPU after the local flags for the Windows MSVC target. Cargo writes the build to
`desktop/target/portable/release/app.exe`. The local build and the browser assets use their
existing flags. Both executables embed the same UI. CI runs the portable build after the checks
have built that UI.

As with other Cargo builds, an explicit environment override such as `RUSTFLAGS` takes
precedence. Leave it unset for a distribution build.
