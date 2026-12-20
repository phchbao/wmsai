#!/usr/bin/env node
// Entry point for MCP clients. Resolves tsx relative to this file, so it works from any working directory.
import { register } from 'tsx/esm/api';

register();
await import('../src/mcp/main.ts');
