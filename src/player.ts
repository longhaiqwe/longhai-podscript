import type { EpisodeResult } from "./search";

export type PlaybackStatus = "idle" | "loading" | "playing" | "paused" | "ended" | "error";

export interface PlaybackEpisode {
	title: string;
	podcast: string;
	audioUrl: string;
	artwork: string;
	duration?: number;
}

export interface PlayerState {
	status: PlaybackStatus;
	episode: PlaybackEpisode | null;
	currentTime: number;
	duration: number;
	errorText: string;
	/** 是否存在可重试的有效音频地址 */
	canRetry: boolean;
}

export interface AudioErrorLike {
	code?: number;
}

export interface AudioLike {
	src: string;
	currentTime: number;
	duration: number;
	paused: boolean;
	preload: string;
	error: AudioErrorLike | null;
	play(): Promise<void> | void;
	pause(): void;
	load(): void;
	removeAttribute(name: string): void;
	addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
	removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
}

export type PlayerListener = (state: PlayerState) => void;

export function initialPlayerState(): PlayerState {
	return {
		status: "idle",
		episode: null,
		currentTime: 0,
		duration: 0,
		errorText: "",
		canRetry: false,
	};
}

/** 校验音频 URL 是否有效且为受支持的协议（http / https）。 */
export function validateAudioUrl(url: string | undefined | null): {
	ok: boolean;
	url: string;
	error: string;
} {
	const trimmed = typeof url === "string" ? url.trim() : "";
	if (!trimmed) {
		return { ok: false, url: "", error: "该单集没有可用的音频地址。" };
	}
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			return { ok: false, url: "", error: "不支持的音频协议，仅支持 http / https 链接。" };
		}
		return { ok: true, url: trimmed, error: "" };
	} catch {
		return { ok: false, url: "", error: "音频地址格式无效，无法播放。" };
	}
}

/** 将秒数格式化为 MM:SS 或 HH:MM:SS。 */
export function formatTime(seconds: number): string {
	if (!Number.isFinite(seconds) || seconds < 0) return "00:00";
	const total = Math.floor(seconds);
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	const mm = String(m).padStart(2, "0");
	const ss = String(s).padStart(2, "0");
	if (h > 0) {
		return `${String(h).padStart(2, "0")}:${mm}:${ss}`;
	}
	return `${mm}:${ss}`;
}

/** 判断两个单集是否代表同一个音频条目。 */
export function isSameEpisode(
	a: Pick<PlaybackEpisode, "audioUrl" | "title" | "podcast"> | null | undefined,
	b: Pick<PlaybackEpisode, "audioUrl" | "title" | "podcast"> | null | undefined,
): boolean {
	if (!a || !b) return false;
	const urlA = (a.audioUrl || "").trim();
	const urlB = (b.audioUrl || "").trim();
	if (urlA && urlB) return urlA === urlB;
	return a.title === b.title && a.podcast === b.podcast;
}

/** 将 HTMLMediaElement 的 MediaError.code 转换为中文提示。 */
export function describeMediaError(code: number | undefined): string {
	switch (code) {
		case 1:
			return "音频加载已中断。";
		case 2:
			return "网络错误，音频加载失败。请检查网络后重试。";
		case 3:
			return "音频解码失败，文件可能已损坏或格式不受支持。";
		case 4:
			return "无法加载该音频地址，可能已失效或格式不支持。";
		default:
			return "音频播放出错，请检查网络或稍后重试。";
	}
}

/** 将 audio.play() Promise 拒绝原因转换为中文提示；AbortError 返回 null 表示静默忽略。 */
export function describePlayRejection(err: unknown): string | null {
	const name =
		err && typeof err === "object" && "name" in err
			? String((err as { name?: unknown }).name ?? "")
			: "";
	if (name === "AbortError") return null;
	if (name === "NotAllowedError") {
		return "播放被浏览器或 Obsidian 阻止，请再次点击播放按钮。";
	}
	if (name === "NotSupportedError") {
		return "不支持该音频格式或无法加载音频源。";
	}
	return "无法播放该音频，请检查网络连接或稍后重试。";
}

function toPlaybackEpisode(ep: EpisodeResult | PlaybackEpisode): PlaybackEpisode {
	return {
		title: (ep.title || "").trim() || "未命名单集",
		podcast: (ep.podcast || "").trim(),
		audioUrl: (ep.audioUrl || "").trim(),
		artwork: ep.artwork || "",
		duration:
			typeof ep.duration === "number" && Number.isFinite(ep.duration) && ep.duration > 0
				? ep.duration
				: undefined,
	};
}

export class PodcastPlayer {
	private audio: AudioLike | null = null;
	private readonly createAudio: () => AudioLike;
	private state: PlayerState = initialPlayerState();
	private listeners: Set<PlayerListener> = new Set();
	/** 用于防止快速切换单集时旧的异步事件覆盖新状态 */
	private loadToken = 0;

	private readonly onLoadStart = () => {
		if (!this.state.episode) return;
		if (this.state.status === "error") return;
		this.patchState({ status: "loading", errorText: "" });
	};

	private readonly onLoadedMetadata = () => {
		if (!this.audio || !this.state.episode) return;
		const d = this.audio.duration;
		if (Number.isFinite(d) && d > 0) {
			this.patchState({ duration: d });
		}
	};

	private readonly onDurationChange = () => {
		if (!this.audio || !this.state.episode) return;
		const d = this.audio.duration;
		if (Number.isFinite(d) && d > 0 && d !== this.state.duration) {
			this.patchState({ duration: d });
		}
	};

	private readonly onTimeUpdate = () => {
		if (!this.audio || !this.state.episode) return;
		const t = Number.isFinite(this.audio.currentTime) && this.audio.currentTime >= 0
			? this.audio.currentTime
			: 0;
		const d =
			Number.isFinite(this.audio.duration) && this.audio.duration > 0
				? this.audio.duration
				: this.state.duration;
		this.patchState({ currentTime: t, duration: d });
	};

	private readonly onPlaying = () => {
		if (!this.state.episode) return;
		this.patchState({ status: "playing", errorText: "" });
	};

	private readonly onPause = () => {
		if (!this.state.episode) return;
		if (this.state.status === "ended" || this.state.status === "error" || this.state.status === "idle") {
			return;
		}
		this.patchState({ status: "paused" });
	};

	private readonly onEnded = () => {
		if (!this.state.episode) return;
		const endTime = this.state.duration > 0 ? this.state.duration : this.state.currentTime;
		this.patchState({ status: "ended", currentTime: endTime });
	};

	private readonly onWaiting = () => {
		if (!this.state.episode) return;
		if (this.state.status === "playing") {
			this.patchState({ status: "loading" });
		}
	};

	private readonly onError = () => {
		if (!this.state.episode) return;
		// 空 src（例如 stop() 清理时）可能触发误报 error 事件，忽略。
		if (!this.audio || !this.audio.src) return;
		const message = describeMediaError(this.audio.error?.code);
		this.patchState({
			status: "error",
			errorText: message,
			canRetry: validateAudioUrl(this.state.episode.audioUrl).ok,
		});
	};

	constructor(createAudio?: () => AudioLike) {
		this.createAudio = createAudio ?? (() => new Audio() as unknown as AudioLike);
	}

	getState(): PlayerState {
		return {
			...this.state,
			episode: this.state.episode ? { ...this.state.episode } : null,
		};
	}

	subscribe(listener: PlayerListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	/** 判断某个单集是否是当前正在加载或播放的条目。 */
	isCurrent(ep: EpisodeResult | PlaybackEpisode | null | undefined): boolean {
		return isSameEpisode(this.state.episode, ep);
	}

	/** 播放指定单集；如果是当前单集则在播放/暂停之间切换。 */
	toggleEpisode(ep: EpisodeResult | PlaybackEpisode): void {
		if (this.isCurrent(ep) && this.state.status !== "idle") {
			if (this.state.status === "playing" || this.state.status === "loading") {
				this.pause();
				return;
			}
			if (this.state.status === "error") {
				this.retry();
				return;
			}
			this.resume();
			return;
		}
		this.loadAndPlay(ep);
	}

	/** 播放/暂停当前已加载的单集。 */
	togglePlayPause(): void {
		if (!this.state.episode) return;
		if (this.state.status === "playing" || this.state.status === "loading") {
			this.pause();
		} else if (this.state.status === "error") {
			this.retry();
		} else {
			this.resume();
		}
	}

	/** 加载并播放指定单集，自动处理缺失或无效音频地址。 */
	loadAndPlay(ep: EpisodeResult | PlaybackEpisode): void {
		const target = toPlaybackEpisode(ep);
		const validation = validateAudioUrl(target.audioUrl);
		const token = ++this.loadToken;

		if (!validation.ok) {
			this.clearAudioSource();
			this.setState({
				status: "error",
				episode: target,
				currentTime: 0,
				duration: target.duration ?? 0,
				errorText: validation.error,
				canRetry: false,
			});
			return;
		}

		const audio = this.ensureAudio();
		this.setState({
			status: "loading",
			episode: { ...target, audioUrl: validation.url },
			currentTime: 0,
			duration: target.duration ?? 0,
			errorText: "",
			canRetry: true,
		});

		try {
			audio.pause();
			audio.src = validation.url;
			audio.currentTime = 0;
			audio.load();
			this.invokePlay(audio, token);
		} catch (err) {
			if (token !== this.loadToken) return;
			const msg = describePlayRejection(err) ?? "无法加载该音频，请稍后重试。";
			this.patchState({ status: "error", errorText: msg, canRetry: true });
		}
	}

	/** 继续播放当前单集；如果已结束则从头播放。 */
	resume(): void {
		if (!this.state.episode) return;
		const validation = validateAudioUrl(this.state.episode.audioUrl);
		if (!validation.ok) {
			this.patchState({ status: "error", errorText: validation.error, canRetry: false });
			return;
		}
		const audio = this.ensureAudio();
		const token = ++this.loadToken;

		if (!audio.src || audio.src !== validation.url) {
			audio.src = validation.url;
			audio.load();
		}

		if (this.state.status === "ended") {
			try {
				audio.currentTime = 0;
			} catch {
				// 忽略部分环境下 seek 尚未就绪
			}
			this.patchState({ currentTime: 0 });
		}

		this.patchState({ status: "loading", errorText: "" });
		this.invokePlay(audio, token);
	}

	pause(): void {
		if (!this.state.episode) return;
		++this.loadToken;
		if (this.audio) {
			try {
				this.audio.pause();
			} catch {
				// 忽略暂停异常
			}
		}
		if (this.state.status !== "error" && this.state.status !== "ended") {
			this.patchState({ status: "paused" });
		}
	}

	/** 跳转到指定秒数，会自动限制在 [0, duration] 范围内。 */
	seek(targetSeconds: number): void {
		if (!this.audio || !this.state.episode) return;
		if (this.state.status === "error" || this.state.status === "idle") return;
		if (!Number.isFinite(targetSeconds)) return;

		const rawDuration =
			Number.isFinite(this.audio.duration) && this.audio.duration > 0
				? this.audio.duration
				: this.state.duration;
		if (!Number.isFinite(rawDuration) || rawDuration <= 0) return;

		const clamped = Math.max(0, Math.min(targetSeconds, rawDuration));
		try {
			this.audio.currentTime = clamped;
			const nextStatus =
				this.state.status === "ended" && clamped < rawDuration ? "paused" : this.state.status;
			this.patchState({ currentTime: clamped, duration: rawDuration, status: nextStatus });
		} catch {
			// 元数据未就绪时部分播放器会抛错，保持当前状态不崩溃
		}
	}

	/** 失败后重试当前单集。 */
	retry(): void {
		if (!this.state.episode) return;
		this.loadAndPlay(this.state.episode);
	}

	/** 停止播放并收起播放器。 */
	stop(): void {
		++this.loadToken;
		this.clearAudioSource();
		this.setState(initialPlayerState());
	}

	/** 插件卸载时释放所有监听与音频资源。 */
	destroy(): void {
		++this.loadToken;
		if (this.audio) {
			this.detachListeners(this.audio);
			try {
				this.audio.pause();
				this.audio.removeAttribute("src");
				this.audio.load();
			} catch {
				// 忽略卸载清理异常
			}
			this.audio = null;
		}
		this.listeners.clear();
		this.state = initialPlayerState();
	}

	private invokePlay(audio: AudioLike, token: number): void {
		let result: Promise<void> | void;
		try {
			result = audio.play();
		} catch (err) {
			if (token !== this.loadToken) return;
			const msg = describePlayRejection(err);
			if (msg) {
				this.patchState({ status: "error", errorText: msg, canRetry: true });
			}
			return;
		}

		if (result && typeof (result as Promise<void>).then === "function") {
			(result as Promise<void>).then(
				() => {
					if (token !== this.loadToken) return;
					if (this.state.status !== "playing") {
						this.patchState({ status: "playing", errorText: "" });
					}
				},
				(err: unknown) => {
					if (token !== this.loadToken) return;
					const msg = describePlayRejection(err);
					if (msg) {
						this.patchState({ status: "error", errorText: msg, canRetry: true });
					}
				},
			);
		}
	}

	private ensureAudio(): AudioLike {
		if (this.audio) return this.audio;
		const audio = this.createAudio();
		audio.preload = "metadata";
		this.attachListeners(audio);
		this.audio = audio;
		return audio;
	}

	private clearAudioSource(): void {
		if (!this.audio) return;
		try {
			this.audio.pause();
			this.audio.removeAttribute("src");
			this.audio.load();
		} catch {
			// 忽略清理异常
		}
	}

	private attachListeners(audio: AudioLike): void {
		audio.addEventListener("loadstart", this.onLoadStart);
		audio.addEventListener("loadedmetadata", this.onLoadedMetadata);
		audio.addEventListener("durationchange", this.onDurationChange);
		audio.addEventListener("timeupdate", this.onTimeUpdate);
		audio.addEventListener("playing", this.onPlaying);
		audio.addEventListener("pause", this.onPause);
		audio.addEventListener("ended", this.onEnded);
		audio.addEventListener("waiting", this.onWaiting);
		audio.addEventListener("error", this.onError);
	}

	private detachListeners(audio: AudioLike): void {
		audio.removeEventListener("loadstart", this.onLoadStart);
		audio.removeEventListener("loadedmetadata", this.onLoadedMetadata);
		audio.removeEventListener("durationchange", this.onDurationChange);
		audio.removeEventListener("timeupdate", this.onTimeUpdate);
		audio.removeEventListener("playing", this.onPlaying);
		audio.removeEventListener("pause", this.onPause);
		audio.removeEventListener("ended", this.onEnded);
		audio.removeEventListener("waiting", this.onWaiting);
		audio.removeEventListener("error", this.onError);
	}

	private patchState(patch: Partial<PlayerState>): void {
		this.setState({ ...this.state, ...patch });
	}

	private setState(next: PlayerState): void {
		this.state = next;
		const snapshot = this.getState();
		for (const listener of this.listeners) {
			listener(snapshot);
		}
	}
}
