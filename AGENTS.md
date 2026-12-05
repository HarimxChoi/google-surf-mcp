# Google Surf repository instructions

## Storage and restore preflight

These checks apply to backups, migrations, restores, and cleanup. They do not block ordinary code work.

1. Before a step that depends on Google Surf, verify the configured MCP transport in the same client that will run it. This package starts a stdio server. A running stdio process does not serve a configured HTTP endpoint. For HTTP, verify the intended listener and an actual MCP call. A config entry, open port, or passive `doctor` report alone does not prove project readback.
2. Before a bulk sync, verify a known record in the intended project and research root through that connection. If the connection or root changed, use an isolated small pilot and read its result back before proceeding. If the check fails, report what failed and leave the dependent transfer or cleanup pending. Do not silently change the client configuration or switch data roots.
3. Before restoring, canonicalize the source and destination paths, including junctions and their targets. Check for running or enabled transfer jobs that manage either path or an ancestor. If ownership is unclear or an overlap exists, use an unrelated staging directory or wait for a coordinated checkpoint. Do not stop or disable jobs without authorization.
4. Confirm the exact archive destination, access, and capacity before copying. Do not run a live database or browser profile from a synchronized drive. Keep the originals until the archive has passed an integrity check and an isolated restore; delete or move originals only with explicit approval.
