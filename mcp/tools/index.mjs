import { readTools } from './read.mjs';
import { formTools } from './forms.mjs';
import { reportTools } from './reports.mjs';

export const tools = [...readTools, ...formTools, ...reportTools];
