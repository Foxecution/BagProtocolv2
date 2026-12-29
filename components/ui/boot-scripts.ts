// Inline scripts for <head>: a saved theme and density apply before the first paint, so nobody sees a flash of the
// default page. Kept out of the 'use client' files: a server component that imports a string from one of those gets a
// reference instead of the string, and the script breaks.

export const THEME_STORAGE_KEY = 'bag-protocol:theme';
export const DENSITY_STORAGE_KEY = 'bag-protocol:density';

export const THEME_BOOT_SCRIPT = `try{if(localStorage.getItem('${THEME_STORAGE_KEY}')==='light'){document.documentElement.dataset.theme='light'}}catch(e){}`;
export const DENSITY_BOOT_SCRIPT = `try{var d=localStorage.getItem('${DENSITY_STORAGE_KEY}');if(d==='100'||d==='80'||d==='67'){document.documentElement.dataset.density=d}}catch(e){}`;
