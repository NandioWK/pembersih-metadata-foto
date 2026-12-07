import './ui/styles.css';
import { mountApp } from './ui/app.ts';

const appRoot = document.getElementById('app');
if (!appRoot) {
  throw new Error('Elemen root #app tidak ditemukan pada dokumen HTML.');
}

mountApp(appRoot);
