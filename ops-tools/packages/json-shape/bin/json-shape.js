#!/usr/bin/env node
import { runBin } from '@ops-tools/core/cli';
import { main } from '../src/cli.js';

await runBin(main);
