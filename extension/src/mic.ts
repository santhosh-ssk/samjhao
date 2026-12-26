// mic.html: asks for the microphone once in a full tab (Chrome can fail to show the prompt in the side view). The
// permission then holds for the extension's pages; nothing is recorded here.
const allow = document.getElementById('allow') as HTMLButtonElement;
const result = document.getElementById('result') as HTMLParagraphElement;

allow.addEventListener('click', () => {
  allow.disabled = true;
  navigator.mediaDevices.getUserMedia({ audio: true }).then(
    (stream) => {
      for (const t of stream.getTracks()) t.stop();
      result.textContent = 'Microphone allowed. You can close this tab and press Start explain again.';
    },
    () => {
      allow.disabled = false;
      result.textContent = 'The microphone was not allowed. You can still type your questions in the side view.';
    },
  );
});
