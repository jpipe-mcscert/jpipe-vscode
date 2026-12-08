import { type Module, inject } from 'langium';
import { createDefaultModule, createDefaultSharedModule, type DefaultSharedModuleContext, type LangiumServices, type LangiumSharedServices, type PartialLangiumServices, type PartialLangiumSharedServices } from 'langium/lsp';
import { JpipeGeneratedModule, JpipeGeneratedSharedModule } from './generated/module.js';
import { JpipeValidator, registerValidationChecks } from './jpipe-validator.js';
import { JpipeScopeProvider } from './jpipe-scope.js';
import { JpipeImportService } from './jpipe-import.js';
import { JpipeCompletionProvider } from './jpipe-completion.js';
import { JpipeDefinitionProvider } from './jpipe-definition-provider.js';
import { JpipeDocumentSymbolProvider } from './jpipe-symbol-provider.js';
import { JpipeNameProvider } from './jpipe-utils.js';
import { JpipeHoverProvider } from './jpipe-hover-provider.js';
import { JpipeSemanticTokenProvider } from './jpipe-semantic-token-provider.js';
import { JpipeRenameProvider } from './jpipe-rename-provider.js';
import { JpipeCodeActionProvider } from './jpipe-code-action-provider.js';
import { JpipeFormatter } from './jpipe-formatter.js';
import { JpipeNodeKindProvider, JpipeTypeHierarchyProvider } from './jpipe-type-hierarchy.js';
import { JpipeCallHierarchyProvider } from './jpipe-call-hierarchy.js';
import { JpipeLanguageServer } from './jpipe-language-server.js';
import { JpipeServerLogger, type LogLevel } from './jpipe-logger.js';
import { JpipeDocumentValidator } from './jpipe-document-validator.js';
import { JpipeExclusionService } from './jpipe-exclusions.js';
import { JpipeUnificationService } from './jpipe-unification.js';
import { JpipeParserErrorMessageProvider } from './jpipe-parser-errors.js';
import { JpipeDocumentBuilder } from './jpipe-document-builder.js';
import { JpipeDocumentUpdateHandler } from './jpipe-document-update-handler.js';
import { CompiledContents, DeclaredContents, ModelContents } from './jpipe-model-contents.js';
import { CompilerReports } from './jpipe-compiler-report.js';

/**
 * Declaration of custom services - add your own service classes here.
 */
export type JpipeAddedServices = {
    validation: {
        JpipeValidator: JpipeValidator
    },
    references: {
        JpipeImportService: JpipeImportService,
        /** A model's elements, for every rule and provider (jpipe-vscode ADR-VSC-0034). */
        ModelContents: ModelContents,
        /**
         * The compiler's reports, which compiled contents read. The language server connects it
         * to its client; until then, there is none, and a composed model's contents cannot tell.
         */
        CompilerReports: CompilerReports
    },
    logger: JpipeServerLogger,
    exclusions: JpipeExclusionService,
    unification: JpipeUnificationService
}

/**
 * Union of Langium default services and your custom services - use this as constructor parameter
 * of custom service classes.
 */
export type JpipeServices = LangiumServices & JpipeAddedServices

/**
 * Shared-service overrides.
 *
 * The language server itself, so that the code-action capability arrives with its kinds
 * attached rather than as a bare boolean; the node-kind provider, so that a template and a
 * justification are told apart in workspace symbols; the document builder, so that a
 * workspace with no model in it still answers; and the update handler, so that an Untitled editor
 * is forgotten once closed.
 */
const JpipeSharedModule: Module<LangiumSharedServices, PartialLangiumSharedServices> = {
    lsp: {
        LanguageServer: (services) => new JpipeLanguageServer(services),
        NodeKindProvider: () => new JpipeNodeKindProvider(),
        DocumentUpdateHandler: (services) => new JpipeDocumentUpdateHandler(services)
    },
    workspace: {
        // Answers requests in a workspace with no model in it; see the class.
        DocumentBuilder: (services) => new JpipeDocumentBuilder(services)
    }
};

function buildJpipeModule(
    logger: JpipeServerLogger,
    exclusions: JpipeExclusionService,
    unification: JpipeUnificationService
): Module<JpipeServices, PartialLangiumServices & JpipeAddedServices> {
    return {
        parser: {
            ParserErrorMessageProvider: () => new JpipeParserErrorMessageProvider()
        },
        validation: {
            JpipeValidator: (services) => new JpipeValidator(services),
            DocumentValidator: (services) => new JpipeDocumentValidator(services, exclusions, logger)
        },
        references: {
            ScopeProvider: (services) => new JpipeScopeProvider(services),
            JpipeImportService: (services) => new JpipeImportService(services),
            CompilerReports: (services) => new CompilerReports(services),
            ModelContents: (services) => new ModelContents(
                new DeclaredContents(),
                new CompiledContents(services.references.CompilerReports)
            ),
            NameProvider: () => new JpipeNameProvider()
        },
        lsp: {
            DefinitionProvider:     (services) => new JpipeDefinitionProvider(services),
            DocumentSymbolProvider: (services) => new JpipeDocumentSymbolProvider(services),
            CompletionProvider:     (services) => new JpipeCompletionProvider(services),
            HoverProvider:          (services) => new JpipeHoverProvider(services),
            SemanticTokenProvider:  (services) => new JpipeSemanticTokenProvider(services),
            RenameProvider:         (services) => new JpipeRenameProvider(services),
            // Binding it is what advertises `typeHierarchyProvider`, as with the two below.
            TypeHierarchyProvider:  (services) => new JpipeTypeHierarchyProvider(services),
            CallHierarchyProvider:  (services) => new JpipeCallHierarchyProvider(services),
            // Binding this is all it takes: `startLanguageServer` advertises
            // `codeActionProvider` from the presence of the service.
            CodeActionProvider:     (services) => new JpipeCodeActionProvider(services),
            // Likewise `documentFormattingProvider` and `documentRangeFormattingProvider`.
            Formatter:              () => new JpipeFormatter()
        },
        logger: () => logger,
        exclusions: () => exclusions,
        unification: () => unification
    };
}

/**
 * Create the full set of services required by Langium.
 *
 * First inject the shared services by merging two modules:
 *  - Langium default shared services
 *  - Services generated by langium-cli
 *
 * Then inject the language-specific services by merging three modules:
 *  - Langium default language-specific services
 *  - Services generated by langium-cli
 *  - Services specified in this file
 *
 * @param context Optional module context with the LSP connection
 * @param logLevel Controls verbosity of the language server log (default: 'info')
 * @returns An object wrapping the shared services and the language-specific services
 */
export function createJpipeServices(context: DefaultSharedModuleContext, logLevel: LogLevel = 'info'): {
    shared: LangiumSharedServices,
    Jpipe: JpipeServices
} {
    const logger = new JpipeServerLogger(logLevel);
    const exclusions = new JpipeExclusionService(logger);
    const unification = new JpipeUnificationService();
    const shared = inject(
        createDefaultSharedModule(context),
        JpipeGeneratedSharedModule,
        JpipeSharedModule
    );
    const Jpipe = inject(
        createDefaultModule({ shared }),
        JpipeGeneratedModule,
        buildJpipeModule(logger, exclusions, unification)
    );
    shared.ServiceRegistry.register(Jpipe);
    registerValidationChecks(Jpipe);
    // Wired here rather than in the service constructor, where reaching for DocumentBuilder
    // during injection would risk a dependency cycle.
    shared.workspace.DocumentBuilder.onUpdate(() => Jpipe.references.JpipeImportService.invalidateCaches());
    if (!context.connection) {
        // Outside a language server (tests, a CLI) nothing will send `initialized`, so it is
        // called here. Deliberately not awaited: with empty params it neither registers nor
        // fetches anything, so it cannot reject, and `createJpipeServices` is synchronous by
        // contract for every caller (#125).
        void shared.workspace.ConfigurationProvider.initialized({});
    }
    return { shared, Jpipe };
}
