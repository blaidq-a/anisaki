/** True on the Android TV build (main.tsx marks the page with the "tv" class before the app renders). */
export const onTv = () => typeof document !== 'undefined' && document.documentElement.classList.contains('tv')
