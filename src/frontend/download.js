// shortcut: Blob + <a download> relies on UI Kit's iframe allowing downloads; confirmed by community reports, verify on the site.
export const download = (filename, text) => {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000); // revoking at once can cancel the download in some browsers (Safari)
};
