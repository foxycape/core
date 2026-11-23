import { getRandomId } from "../../../kernal/common/uuid";
import { EventNames, FileLocation, ICoreNavigator, IFileParser, isOptionKey, IPagingNavigator, WritingMode, IStyleProvider, INavPointNavigator, INavPointProvider, Theme, Direction, yieldToMain } from "../../../kernal";
import type { Reader } from "../../../kernal/Reader";
import { watchScroll } from "../../../kernal/html/events";
import { isHtmlOptionKey } from "../HtmlOptions";
import { HtmlCoreNavigator } from "./navigator/HtmlCoreNavigator";
import { HtmlPagingNavigator } from "./navigator/HtmlPagingNavigator";
import { HtmlNavPointNavigator } from "./navigator/HtmlNavPointNavigator";
import { HtmlNavPointProvider } from "./navigator/HtmlNavPointProvider";
import { IHtmlRenderer } from "./IHtmlRenderer";
import { HtmlProgressTracker } from "./progress/HtmlProgressTracker";
import { HtmlDocumentsProvider } from "./documents/HtmlDocumentsProvider";
import { HtmlOptions } from "../HtmlOptions";
import { IHtmlProgressTracker } from "./progress/IHtmlIProgressTracker";
import { IHtmlRendererLayout } from "./layout/IHtmlRendererLayout";
import { HtmlRendererLayout } from "./layout/HtmlRendererLayout";
import { getLayoutGeometry, resolveHtmlTextDirection } from "./layout/resolveLayoutRoute";
import { shouldSetUserChangedProgress } from "../../../kernal/progress/userChangedProgress";
import { HtmlStyleProvider } from "./style/HtmlStyleProvider";
import { IHtmlDocument } from "./IHtmlDocument";
import { HtmlThemeApplier } from "./style/HtmlThemeApplier";
import { HtmlDocumentsResizeObserver } from "./documents/HtmlDocumentsResizeObserver";
import { HtmlContentProcessor } from "./html/HtmlContentProcessor";
import { IHtmlContentProcessor } from "./html/IHtmlContentProcessor";
import { IHtmlThemeApplier } from "./style/IHtmlThemeApplier";
import { ILanguageHighlighter } from "./style/ILanguageHighlighter";
import { HtmlImageLoader } from "./image/HtmlImageLoader";
import { HtmlImageObserver } from "./image/HtmlImageObserver";
import { HtmlFullscreenRestorer } from "./documents/HtmlFullscreenRestorer";
import { IHtmlImageLoader } from "./image/IHtmlImageLoader";
import { isProgrammaticScroll, isUserScrollSettling, markUserScroll, releaseAbsoluteLocate } from "./location/scrollActivity";

export class HtmlRenderer extends HtmlDocumentsProvider implements IHtmlRenderer {
    readonly progressTracker: IHtmlProgressTracker;
    readonly navPointProvider: INavPointProvider;
    readonly navigator: ICoreNavigator;
    readonly navPointNavigator: INavPointNavigator;
    readonly pagingNavigator: IPagingNavigator;
    readonly styleProvider: IStyleProvider;
    private isInitRenderer: boolean = false;
    private readonly rendererLayout: IHtmlRendererLayout;
    private currentInstanceId: string;
    private readonly themeApplier: IHtmlThemeApplier;
    private readonly documentsResizeObserver: HtmlDocumentsResizeObserver;
    private readonly contentProcessor: IHtmlContentProcessor;
    protected imageLoader: IHtmlImageLoader;
    private readonly imageObserver: HtmlImageObserver;
    private readonly fullscreenRestorer: HtmlFullscreenRestorer;
    private scrollWatchTarget?: Document | Element;
    private scrollWatchState?: { _eventHandler: (e: Event) => void };

    constructor(owner: Reader, fileParser: IFileParser, readerContainer: HTMLElement, htmlOptions: HtmlOptions) {
        super(owner, fileParser, readerContainer, htmlOptions);

        this.progressTracker = new HtmlProgressTracker(owner, this, htmlOptions);
        this.rendererLayout = new HtmlRendererLayout(owner, this, this.rendererViewport, this.progressTracker, htmlOptions);
        this.navPointProvider = new HtmlNavPointProvider(this, htmlOptions);
        this.navigator = new HtmlCoreNavigator(this, htmlOptions);
        this.navPointNavigator = new HtmlNavPointNavigator(owner.locale, owner.notifier, this, this.navigator, this.navPointProvider);
        this.pagingNavigator = new HtmlPagingNavigator(this, this.navigator, htmlOptions);
        this.styleProvider = new HtmlStyleProvider(this);
        this.currentInstanceId = getRandomId(true);
        this.themeApplier = new HtmlThemeApplier(this);
        this.documentsResizeObserver = new HtmlDocumentsResizeObserver(this, this.rendererViewport, this.progressTracker, this.rendererLayout);
        this.contentProcessor = new HtmlContentProcessor(fileParser);
        this.imageLoader = this.createImageLoader();
        this.imageObserver = new HtmlImageObserver(this, htmlOptions);
        this.fullscreenRestorer = new HtmlFullscreenRestorer(this, this.progressTracker);
        this.bindEvents();
        this.bindScrollWatch();
        this.injectProcessHandlers();
    }
    get id(): string {
        return this.currentInstanceId;
    }

    protected createImageLoader(): IHtmlImageLoader {
        return new HtmlImageLoader(this, this.rendererViewport, this.htmlOptions);
    }

    private injectProcessHandlers = () => {
        this.addDocumentPreprocess(this.preprocessHandler);
    }
    private async resolveCurrentTheme(): Promise<Theme | undefined> {
        const themeProvider = await this.owner.services.get("themeProvider");
        return themeProvider?.getCurrentTheme() ?? new Theme();
    }
    protected preprocessHandler = async (doc: IHtmlDocument) => {
        await this.contentProcessor.preprocess(doc);
        await this.styleProvider.injectStyles(doc);
        const theme = await this.resolveCurrentTheme();
        if (theme) {
            await this.themeApplier.applyToDocument(doc, theme);
        }
        await this.rendererLayout.applyDocStyles(doc);
        await this.imageLoader.preprocessImages(doc);
        const languageHighlighter = await this.getHighlighter();
        if (languageHighlighter) {
            await languageHighlighter.highlight(doc);
        }
    };

    /**
     * Hosts that highlight fenced code blocks override this.
     * Core does not ship a highlighter.
     */
    protected async getHighlighter(): Promise<ILanguageHighlighter | undefined> {
        return undefined;
    }

    protected bindEvents() {
        this.owner.events.on(EventNames.OptionsChange, this.onOptionsChange);
        this.owner.events.on(EventNames.PageChange, this.onPageChange);
        this.owner.events.on(EventNames.DocumentSizeChange, this.onDocumentSizeChange);
    }

    protected unbindEvents() {
        this.owner.events.off(EventNames.OptionsChange, this.onOptionsChange);
        this.owner.events.off(EventNames.PageChange, this.onPageChange);
        this.owner.events.off(EventNames.DocumentSizeChange, this.onDocumentSizeChange);
    }

    private bindScrollWatch() {
        const hostViewport = this.owner.getHostViewport();
        this.scrollWatchTarget = hostViewport.mode == "window"
            ? hostViewport.scrollWatchTarget
            : this.getScrollElement();
        if (!this.scrollWatchTarget) {
            return;
        }
        this.scrollWatchState = watchScroll(
            this.scrollWatchTarget,
            this.owner.options.calcScrollDirection,
            async (state, e) => {
                this.owner.events.emit(EventNames.ReaderDebounceScroll, state, e);
                this.progressTracker.notifyProgressChange();
            },
            (e: Event) => {
                if (isProgrammaticScroll() || !e.isTrusted) {
                    return;
                }
                if (this.owner.onProgressChangeGuard) {
                    if (this.owner.context?.progress?.current) {
                        const allowContinue = this.owner.onProgressChangeGuard(
                            this.owner.context.progress.current,
                        );
                        if (!allowContinue) {
                            e.preventDefault();
                        }
                    }
                }
                markUserScroll();
                releaseAbsoluteLocate();
                this.owner.events.emit(EventNames.ReaderOriginalScroll, e);
            },
        );
    }

    private onPageChange = async () => {
        this.progressTracker.notifyProgressChange();
    };

    private onDocumentSizeChange = async () => {
        // Page turns set userChangedProgress. Do not snap transform back to the
        // still-stale currentLocation (progress updates are debounced 300ms).
        if (this.owner.context.userChangedProgress) {
            return;
        }
        if (isProgrammaticScroll() || isUserScrollSettling()) {
            return;
        }
        await this.delayRestoreReadingPosition();
    };

    private onOptionsChange = async (path: string) => {
        const rendererContainer = this.getRendererContainer();
        if (!rendererContainer || !rendererContainer.ownerDocument.defaultView)
            return;
        if (isOptionKey(path) || isHtmlOptionKey(path)) {

            // These variables cause page width changes, so we need to record position information in advance
            const requireReload = isHtmlOptionKey(path);

            if (requireReload) {
                if (!this.owner.context.currentLocation?.precise) {
                    const progress = await this.progressTracker.getProgress(true)
                    if (progress) {
                        this.owner.context.currentLocation = progress.location;
                    }
                }
                this.owner.context.setUserChangedProgress(false)
            }
            this.rendererViewport.applyCssVariables();
            await yieldToMain();
            if (requireReload) {
                for (const doc of this.getLoadedDocuments()) {
                    await this.rendererLayout.applyDocStyles(doc);
                }
                if (!this.owner.context.userChangedProgress) {
                    await this.reload();
                }
            }
        }
    }
    override async load(location?: FileLocation, isReload?: boolean): Promise<void> {
        if (!location) {
            const progress = this.owner.context.progress;
            location = progress?.location;
        }

        // IntersectionObserver must exist before DocumentLoad → observe()
        if (!this.isInitRenderer) {
            this.isInitRenderer = true;
            this.documentsResizeObserver.register();
            this.imageObserver.register();
        }

        await super.load(location, isReload);
        if (this.shouldFlushProgressAfterLocate(location, isReload)) {
            this.progressTracker.notifyProgressChange(true);
        }
    }

    /**
     * Page-mode jumps only transform the viewport, so they never emit PageChange.
     * Scroll-mode mark jumps set suppressScroll and scroll after load returns.
     */
    private shouldFlushProgressAfterLocate(location: FileLocation | undefined, isReload?: boolean): boolean {
        if (!location || !shouldSetUserChangedProgress(isReload, location.from)) {
            return false;
        }
        return !(getLayoutGeometry(this.htmlOptions).flipMode == "scroll" && location.suppressScroll);
    }

    getFileParser(): IFileParser {
        return this.fileParser;
    }

    get writingMode(): WritingMode {
        return this.htmlOptions.writingMode ?? 'horizontal-tb';
    }

    get direction(): Direction {
        return resolveHtmlTextDirection(this.htmlOptions);
    }

    get layout(): IHtmlRendererLayout {
        return this.rendererLayout;
    }

    async applyTheme(theme: Theme): Promise<void> {
        await this.themeApplier.applyTheme(theme);
        const languageHighlighter = await this.getHighlighter();
        if (languageHighlighter) {
            await languageHighlighter.applyTheme(theme);
        }
    }

    override async dispose(): Promise<void> {
        this.unbindEvents();
        const scrollTarget = this.scrollWatchTarget ?? this.getScrollElement();
        if (scrollTarget && this.scrollWatchState?._eventHandler) {
            scrollTarget.removeEventListener("scroll", this.scrollWatchState._eventHandler, true);
            this.scrollWatchState = undefined;
            this.scrollWatchTarget = undefined;
        }
        await this.progressTracker.dispose();
        await this.fullscreenRestorer.dispose();
        await this.imageObserver.dispose();
        await this.imageLoader.dispose();
        await super.dispose();
        await this.styleProvider?.dispose();
        await this.navPointProvider?.dispose()
        await this.pagingNavigator?.dispose()
        await this.documentsResizeObserver.dispose();
        await this.contentProcessor.dispose();
    }
}
