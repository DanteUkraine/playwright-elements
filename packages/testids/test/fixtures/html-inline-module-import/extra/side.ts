// Outside tsconfig include, reached only through the inline module script in
// index.html. Vite bundles it; the analysis must walk it too, and it must run
// in production (it appends a marker element — no test attribute).
const p = document.createElement('p');
p.id = 'side-effect';
p.textContent = 'side-ran';
document.body.appendChild(p);
