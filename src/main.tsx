import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import App from './App';
import './index.css';
import './chat/chat.css';
import './chat/pictures.css';
import './chat/team.css';
import './chat/ask.css';
import './chat/tasks.css';
import './chat/work.css';
import './search.css';
import './themes/themes.css';

const root = document.getElementById('root');
if (!root) throw new Error('#root element missing from index.html');

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
