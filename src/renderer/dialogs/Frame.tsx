import type { ComponentProps } from 'react';
import { Dialog as Base } from '../lib/ui.tsx';

/** The shared Dialog, marked so that styles/dialogs.css applies here and nowhere else. */
export const Dialog = (p: ComponentProps<typeof Base>) => <Base {...p} className={`lk ${p.className ?? ''}`} />;
