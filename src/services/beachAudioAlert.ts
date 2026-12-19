/**
 * PraiaPay - Serviço de Alerta Sonoro de Alta Frequência Náutico (Web Audio API)
 * Projetado para cortar o ruído branco do ambiente praiano (ondas, vento, música de quiosque e liquidificadores).
 */

class BeachAudioAlertService {
  private audioCtx: AudioContext | null = null;
  private soundEnabled: boolean = true;

  constructor() {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('praiapay_sound_enabled');
      this.soundEnabled = saved !== 'false';
    }
  }

  private initContext() {
    if (!this.audioCtx && typeof window !== 'undefined') {
      const AudioContextClass =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (AudioContextClass) {
        this.audioCtx = new AudioContextClass();
      }
    }
  }

  public isEnabled(): boolean {
    return this.soundEnabled;
  }

  public toggleSound(): boolean {
    this.soundEnabled = !this.soundEnabled;
    if (typeof window !== 'undefined') {
      localStorage.setItem('praiapay_sound_enabled', String(this.soundEnabled));
    }
    if (this.soundEnabled) {
      this.playHighPiercingAlert();
    }
    return this.soundEnabled;
  }

  /**
   * Alerta náutico de dupla frequência penetrante (Lá 5 a Lá 6 com harmônicos)
   * Eficaz em ambientes com barulho de praia superior a 75dB.
   */
  public playHighPiercingAlert() {
    if (!this.soundEnabled) return;
    try {
      this.initContext();
      if (!this.audioCtx) return;

      if (this.audioCtx.state === 'suspended') {
        this.audioCtx.resume();
      }

      const now = this.audioCtx.currentTime;

      // Primeiro oscilador: Onda quadrada penetrante
      const osc1 = this.audioCtx.createOscillator();
      const osc2 = this.audioCtx.createOscillator();
      const gain = this.audioCtx.createGain();

      osc1.type = 'square';
      osc1.frequency.setValueAtTime(880, now); // 880 Hz
      osc1.frequency.exponentialRampToValueAtTime(1760, now + 0.12); // Pula para 1760 Hz

      osc2.type = 'triangle';
      osc2.frequency.setValueAtTime(1320, now);
      osc2.frequency.exponentialRampToValueAtTime(1760, now + 0.18);

      gain.gain.setValueAtTime(0.35, now);
      gain.gain.exponentialRampToValueAtTime(0.01, now + 0.32);

      osc1.connect(gain);
      osc2.connect(gain);
      gain.connect(this.audioCtx.destination);

      osc1.start(now);
      osc2.start(now);
      osc1.stop(now + 0.32);
      osc2.stop(now + 0.32);

      // Vibração no aparelho se disponível
      if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
        navigator.vibrate([100, 50, 100]);
      }
    } catch {
      // Ignora falhas de áudio em ambientes silenciosos/bloqueados
    }
  }

  /**
   * Som de confirmação de entrega concluída
   */
  public playSuccessChime() {
    if (!this.soundEnabled) return;
    try {
      this.initContext();
      if (!this.audioCtx) return;

      if (this.audioCtx.state === 'suspended') {
        this.audioCtx.resume();
      }

      const now = this.audioCtx.currentTime;
      const osc = this.audioCtx.createOscillator();
      const gain = this.audioCtx.createGain();

      osc.type = 'sine';
      osc.frequency.setValueAtTime(523.25, now); // Dó 5
      osc.frequency.setValueAtTime(659.25, now + 0.08); // Mi 5
      osc.frequency.setValueAtTime(783.99, now + 0.16); // Sol 5
      osc.frequency.setValueAtTime(1046.5, now + 0.24); // Dó 6

      gain.gain.setValueAtTime(0.25, now);
      gain.gain.exponentialRampToValueAtTime(0.01, now + 0.45);

      osc.connect(gain);
      gain.connect(this.audioCtx.destination);

      osc.start(now);
      osc.stop(now + 0.45);

      if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
        navigator.vibrate([40, 60, 40]);
      }
    } catch {
      // ignore
    }
  }
}

export const beachAudio = new BeachAudioAlertService();
