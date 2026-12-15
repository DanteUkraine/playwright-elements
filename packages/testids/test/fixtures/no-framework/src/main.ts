import { view } from './view';

document.querySelector('#app')?.append(String(JSON.stringify(view('row-1'))));
