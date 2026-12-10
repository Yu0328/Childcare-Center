import { readTools } from './read.mjs';
import { formTools } from './forms.mjs';
import { reportTools } from './reports.mjs';
import { planTools } from './plans.mjs';

export const tools = [...readTools, ...formTools, ...reportTools, ...planTools];
