# API tokens and MCP

Settings - API tokens & MCP creates tokens with per-area read/write/admin
permissions (presets: Read only, Read + write, Full, or custom). Existing
tokens can be copied again, rotated and revoked. Plaintext is never stored:
lookup is by SHA-256 hash, copy uses AES-GCM ciphertext keyed from the auth
secret.

- Agent guide: `GET /api/agent-guide` (public catalogue)
- MCP: `POST /api/mcp` with `Authorization: Bearer inv_live_...`
  Tools: `invoiceui_whoami`, `invoiceui_list_endpoints`,
  `invoiceui_agent_guide`, `invoiceui_call_endpoint`
- The same token works directly on `/api/private/*`. Every workspace command
  and data collection maps to one area and action; sending, sharing, voiding,
  deleting, refunds, exports and token management need admin.
