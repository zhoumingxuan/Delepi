import { createContext } from 'react';
import type { EditOrigin } from '@shared/smart-edit';

export const SmartEditOrigin = createContext<EditOrigin>({});
