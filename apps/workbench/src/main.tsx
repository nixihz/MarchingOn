import { createRoot } from 'react-dom/client';
import { request } from './api';
import { s, text } from '../contracts/codec';
import App from './App';
import './styles.css';

const root = createRoot(document.getElementById('root')!);
const target = s.object({ projectId: text(128), taskId: text(128) }, true);

async function start() {
  // 直接访问和刷新都重新鉴权。解析失败时不挂载默认项目，避免短暂展示其他任务。
  if (location.pathname.includes('/', 1)) {
    root.render(<main className="welcome" role="status">正在打开 Issue…</main>);
    try {
      if (location.search || location.hash) throw new Error('Issue 链接包含额外参数。');
      const result = target.parse(await request('/api/task-link?path=' + encodeURIComponent(location.pathname)));
      history.replaceState({ linkedTask: result }, '', location.href);
    } catch (error) {
      root.render(<main className="welcome"><div><p role="alert">{error instanceof Error ? error.message : '无法打开该 Issue。'}</p>
        <a href="/">返回工作台</a></div></main>);
      return;
    }
  }
  root.render(<App />);
}

void start();
