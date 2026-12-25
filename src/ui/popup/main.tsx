import '../../assets/style/popup.scss';
import { createRoot } from 'react-dom/client';
import { applyTheme } from '../../shared/theme.ts';
import { Popup } from './Popup.tsx';

void applyTheme(document.body);
createRoot(document.getElementById('root')!).render(<Popup />);
