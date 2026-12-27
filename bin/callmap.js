#!/usr/bin/env node
import { main } from "../src/cli.ts";
main(process.argv.slice(2)).then(() => process.exit(0), (e) => { console.error(`callmap: ${e.message}`); process.exit(1); });
