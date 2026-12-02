#!/usr/bin/env node
import { runBin } from '@ops-tools/core/cli';
import { main } from '../cli/cli.js';

await runBin(main);
