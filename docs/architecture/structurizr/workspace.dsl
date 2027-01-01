workspace "PRKS" "Current implemented architecture - Personal Research Knowledge System" {
    !impliedRelationships false

    model {
        researcher = person "Researcher" "Organizes research, reads and annotates PDFs, and maintains knowledge relationships."
        operator = person "Instance operator" "Installs, configures, upgrades and recovers a PRKS instance."
        prks = softwareSystem "PRKS" "Self-hosted research library with durable offline operations for supported edits." {
            !docs documentation
            !adrs decisions
            url "https://github.com/Fooftilly/PRKS/tree/@REVISION@"

            browser = container "Browser application" "Research UI, workspace, local cache and durable intent." "Vue 3, TypeScript, JavaScript, IndexedDB" {
                url "https://github.com/Fooftilly/PRKS/tree/@REVISION@/frontend-app/src"
                vue = component "Vue feature and shell views" "Route pages, dialogs, chrome and view-local drafts; render existing owners' projections." "Vue 3 / TypeScript" {
                    url "https://github.com/Fooftilly/PRKS/tree/@REVISION@/frontend-app/src/features"
                }
                typedApi = component "Typed API client and queries" "Typed HTTP contracts and disposable TanStack Query snapshots for the routes that own them." "TypeScript / TanStack Query" {
                    url "https://github.com/Fooftilly/PRKS/tree/@REVISION@/frontend-app/src/api"
                }
                workspace = component "Workspace and route coordination" "One route model, TabContext generation, tab and split ownership, and live effects; typed layout model plus classic coordinator." "TypeScript / JavaScript" {
                    url "https://github.com/Fooftilly/PRKS/blob/@REVISION@/frontend/js/workspace-tabs.js"
                }
                offline = component "Offline read runtime" "Connectivity and read-through policy; effective projections over disposable server snapshots." "JavaScript" {
                    url "https://github.com/Fooftilly/PRKS/blob/@REVISION@/frontend/js/offline-runtime.js"
                }
                syncClient = component "Durable operation runtime" "Persists supported edits, claims and replays operations, handles conflicts and reconciles acknowledgements." "JavaScript / TypeScript" {
                    url "https://github.com/Fooftilly/PRKS/blob/@REVISION@/frontend/js/sync-runtime.js"
                }
                localStore = component "Browser local storage owners" "IndexedDB durable user intent and disposable cache records; distinct lifetime and scope." "IndexedDB" {
                    url "https://github.com/Fooftilly/PRKS/blob/@REVISION@/frontend/js/local-store.js"
                }
                sw = component "Service worker" "App shell and static asset availability, focused managed PDF cache; does not own API mutations." "Service Worker / Cache API" {
                    url "https://github.com/Fooftilly/PRKS/blob/@REVISION@/frontend/sw.source.js"
                }
                pdfClient = component "PDF viewer and annotation runtime" "Document ownership, viewer integration, annotation edits, catch-up and managed copy export." "JavaScript / EmbedPDF" {
                    url "https://github.com/Fooftilly/PRKS/blob/@REVISION@/frontend/js/components/works-pdf.js"
                }
            }
            web = container "Web server" "Serves built frontend assets and the admitted HTTP API." "Python 3.14 / Uvicorn" {
                url "https://github.com/Fooftilly/PRKS/tree/@REVISION@/backend/web"
                http = component "HTTP admission and routing" "Uvicorn adapter, trusted Host and Origin checks, route dispatch, response headers and request limits." "Python / ASGI" {
                    url "https://github.com/Fooftilly/PRKS/tree/@REVISION@/backend/web"
                }
                api = component "API controllers and wire contracts" "Typed route table and family controllers; parse input and map domain results." "Python / Pydantic" {
                    url "https://github.com/Fooftilly/PRKS/tree/@REVISION@/backend/api"
                }
                identity = component "Identity and Library authorization" "Session and setup admission, capability and Library epoch, canonical command/query context." "Python / Argon2id" {
                    url "https://github.com/Fooftilly/PRKS/tree/@REVISION@/backend/domain/identity"
                }
                domain = component "Domain commands and queries" "Canonical Works, People, organization, Research Projects and research relationship operations." "Python" {
                    url "https://github.com/Fooftilly/PRKS/tree/@REVISION@/backend/domain"
                }
                sync = component "Durable operation protocol" "Normalizes envelopes, checks dependencies, claims operation identity and ledgers terminal outcomes in the transaction." "Python" {
                    url "https://github.com/Fooftilly/PRKS/tree/@REVISION@/backend/sync"
                }
                lookup = component "Bibliographic metadata lookup" "Explicit DOI or ISBN lookup; returns reviewable candidates and does not save fields." "Python / HTTPS" {
                    url "https://github.com/Fooftilly/PRKS/blob/@REVISION@/backend/domain/works/lookup.py"
                }
                pdf = component "Managed PDF operations" "PDF processing, annotation adoption/materialization, page labels and safe byte replacement." "Python / PyMuPDF / qpdf" {
                    url "https://github.com/Fooftilly/PRKS/tree/@REVISION@/backend/pdf"
                }
                media = component "Derived media and remote images" "Thumbnails and bounded portrait/image fetching and transcoding; derived cache publication." "Python / Pillow" {
                    url "https://github.com/Fooftilly/PRKS/tree/@REVISION@/backend/media"
                }
                search = component "Search and derived indexing" "Queries and rebuilds derived search state from canonical records and extracted PDF text." "Python / PostgreSQL" {
                    url "https://github.com/Fooftilly/PRKS/tree/@REVISION@/backend/domain/search"
                }
                maintenance = component "Backup and restore" "Verified logical archives, staging, consistent restore and maintenance/epoch fencing." "Python" {
                    url "https://github.com/Fooftilly/PRKS/tree/@REVISION@/backend/domain/maintenance"
                }
                storage = component "Managed object storage" "Storage keys, immutable objects, root binding and file durability; paths are not identity." "Python / filesystem" {
                    url "https://github.com/Fooftilly/PRKS/tree/@REVISION@/backend/storage"
                }
                persistence = component "Database and isolation boundary" "Connection pool, transaction helpers, scoped access and enforced Library row isolation." "Python / psycopg / RLS" {
                    url "https://github.com/Fooftilly/PRKS/tree/@REVISION@/backend/db"
                }
                enqueue = component "Durable job queue" "Enqueues work for the background job owner, including transactionally scheduled work." "Python / PostgreSQL" {
                    url "https://github.com/Fooftilly/PRKS/blob/@REVISION@/backend/jobs/queue.py"
                }
            }
            worker = container "Background worker" "Claims leased jobs, runs domain-owned handlers, retries and repairs derived data." "Python / psycopg" {
                url "https://github.com/Fooftilly/PRKS/tree/@REVISION@/backend/jobs"
            }
            migrate = container "Migration process" "One-shot schema application and deployment root-binding checks." "Python / SQL" {
                url "https://github.com/Fooftilly/PRKS/blob/@REVISION@/backend/runtime/process_roles.py"
            }
            adminEvents = container "Admin event forwarder" "Optional Compose service without network; reads the security log read-only and writes the admin and capacity lines to its output for the Docker log driver." "Python" {
                url "https://github.com/Fooftilly/PRKS/blob/@REVISION@/backend/runtime/security_log_follow.py"
            }
            parser = container "Confined document processing child" "Transient restricted process, not a separately deployed service; reads named inputs and produces bounded scratch results." "Python / native parsers / Linux Landlock and seccomp" {
                url "https://github.com/Fooftilly/PRKS/blob/@REVISION@/backend/runtime/restricted_process.py"
            }
            db = container "Library database" "Canonical relational records, identity, operation ledger and durable jobs; also derived indexes." "PostgreSQL 18" "Database" {
                url "https://github.com/Fooftilly/PRKS/tree/@REVISION@/backend/db/schema"
            }
            files = container "Managed file storage" "Canonical managed assets plus separate disposable caches within the bound storage root." "Local filesystem" "FileStorage" {
                url "https://github.com/Fooftilly/PRKS/tree/@REVISION@/backend/storage"
            }
        }
        crossref = softwareSystem "Crossref" "Returns bibliographic metadata for a DOI." "External" {
            url "https://www.crossref.org/documentation/retrieve-metadata/rest-api/"
        }
        openlibrary = softwareSystem "Open Library" "Returns bibliographic metadata for an ISBN." "External" {
            url "https://openlibrary.org/dev/docs/api/books"
        }
        videoSites = softwareSystem "Video sites" "YouTube, Vimeo, Dailymotion, TED and sites that the Owner added: playback and metadata. Outside sources, such as the Internet Archive, arXiv, Gallica and HathiTrust: playback, metadata and PDFs." "External"
        images = softwareSystem "Public image hosts" "User-selected public sources for remote image references." "External"
        logCollector = softwareSystem "Log collector" "Optional operator-run syslog server that receives service output when forwarding is enabled." "External" {
            url "https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/security-events.md"
        }

        researcher -> prks "Uses the research library" "Web browser"
        operator -> prks "Installs and administers the instance" "CLI / Web browser"
        prks -> crossref "Looks up a DOI on explicit request" "HTTPS"
        prks -> openlibrary "Looks up an ISBN on explicit request" "HTTPS"
        prks -> videoSites "Uses video playback and metadata" "HTTPS"
        prks -> images "Fetches supported public image references" "HTTPS"
        prks -> logCollector "Service output sent by Docker's syslog driver when forwarding is enabled" "Syslog over TLS"
        researcher -> browser "Uses research views" "Web browser"
        operator -> web "Configures and administers the instance" "HTTP/HTTPS"
        operator -> migrate "Runs the schema migration role" "CLI"
        browser -> web "Loads frontend assets and calls the API" "HTTP/HTTPS"
        browser -> videoSites "Loads a video player after Play" "HTTPS"
        web -> crossref "Looks up DOI metadata" "HTTPS"
        web -> openlibrary "Looks up ISBN metadata" "HTTPS"
        web -> videoSites "Looks up metadata, downloads PDFs of outside sources" "HTTPS"
        web -> images "Fetches supported public images" "HTTPS"
        web -> db "Reads and writes admitted canonical state" "PostgreSQL protocol / SQL"
        web -> files "Reads and writes managed objects via storage owners" "Filesystem I/O"
        web -> parser "Starts bounded document or image processing" "Restricted subprocess"
        worker -> db "Claims jobs and executes domain transactions" "PostgreSQL protocol / SQL"
        worker -> files "Processes managed objects and publishes derived results" "Filesystem I/O"
        worker -> parser "Runs bounded extraction and other document processing" "Restricted subprocess"
        migrate -> db "Applies schema and checks pairing" "PostgreSQL protocol / SQL"
        migrate -> files "Checks storage binding and startup generation" "Filesystem I/O"
        adminEvents -> files "Reads the security log without writing" "Filesystem I/O, read-only mount"
        web -> logCollector "Output sent by Docker's syslog driver when forwarding is enabled" "Syslog over TLS"
        worker -> logCollector "Output sent by Docker's syslog driver when forwarding is enabled" "Syslog over TLS"
        migrate -> logCollector "Output sent by Docker's syslog driver when forwarding is enabled" "Syslog over TLS"
        adminEvents -> logCollector "Admin and capacity lines sent by Docker's syslog driver" "Syslog over TLS"

        researcher -> vue "Uses feature views and dialogs" "Web browser"
        vue -> workspace "Sends navigation and layout intents" "Typed calls / runtime bridge"
        workspace -> vue "Presents owner-scoped route and workspace state" "Runtime bridge"
        vue -> typedApi "Calls typed services where the feature owns requests" "TypeScript calls"
        vue -> syncClient "Uses shared durable writers for supported edits" "Runtime bridge"
        workspace -> offline "Reads offline-aware route projections" "JavaScript calls"
        offline -> localStore "Reads and publishes disposable snapshots through owners" "IndexedDB API"
        syncClient -> localStore "Persists and reconciles durable operations through owners" "IndexedDB API"
        syncClient -> web "Sends and retries operation envelopes" "HTTP/HTTPS JSON"
        typedApi -> web "Requests typed API data" "HTTP/HTTPS JSON"
        vue -> pdfClient "Hosts and controls the document runtime" "Runtime bridge"
        pdfClient -> syncClient "Uses durable annotation writers" "JavaScript calls"
        pdfClient -> web "Reads managed PDF bytes and persists authorized copies" "HTTP/HTTPS"
        sw -> web "Fetches shell, assets and scoped PDF content" "HTTP/HTTPS"

        browser -> http "Sends requests" "HTTP/HTTPS"
        http -> identity "Admits sessions and setup requests" "Python calls"
        http -> api "Dispatches the admitted route" "Python calls"
        api -> identity "Invokes identity and administration commands" "Python calls"
        api -> domain "Invokes canonical commands and queries" "Python calls"
        api -> sync "Submits one durable operation" "Python calls"
        api -> lookup "Requests candidate bibliographic fields" "Python calls"
        api -> pdf "Requests managed PDF operations" "Python calls"
        api -> media "Requests images and thumbnails" "Python calls"
        api -> maintenance "Invokes backup and restore operations" "Python calls"
        api -> search "Invokes search queries" "Python calls"
        domain -> identity "Uses scoped authorized commands and queries" "Python calls"
        domain -> persistence "Reads and writes canonical records" "Python calls"
        sync -> identity "Enforces authorized Library context and epoch" "Python calls"
        sync -> domain "Applies registered family handlers" "Python calls"
        sync -> persistence "Claims operation IDs and stores outcomes" "Python calls"
        identity -> persistence "Establishes scoped transactions and sessions" "Python calls"
        lookup -> crossref "Requests DOI metadata" "HTTPS JSON"
        lookup -> openlibrary "Requests ISBN metadata" "HTTPS JSON"
        domain -> pdf "Coordinates managed document operations" "Python calls"
        domain -> storage "Manages assets through canonical owners" "Python calls"
        domain -> enqueue "Schedules durable follow-up work" "Python calls"
        pdf -> storage "Accesses managed bytes through storage owners" "Python calls"
        pdf -> parser "Processes untrusted PDFs in restricted children" "Restricted subprocess"
        media -> parser "Transcodes or renders untrusted inputs in restricted children" "Restricted subprocess"
        media -> images "Fetches bounded public image responses" "HTTPS"
        media -> storage "Publishes managed or derived bytes through owners" "Python calls"
        search -> persistence "Reads and rebuilds derived search rows" "Python calls"
        maintenance -> persistence "Takes consistent snapshots and performs restore" "Python calls"
        maintenance -> storage "Verifies, stages and restores referenced objects" "Python calls"
        maintenance -> enqueue "Schedules post-restore repair" "Python calls"
        enqueue -> persistence "Persists job records" "Python calls"
        persistence -> db "Executes scoped database transactions" "PostgreSQL protocol / SQL"
        storage -> files "Accesses objects by storage key" "Filesystem I/O"
    }

    views {
        systemContext prks "Context" "Users and external integrations" {
            include *
            autoLayout lr
        }
        container prks "Containers" "Implemented processes and data stores" {
            include *
            autoLayout lr
        }
        component browser "BrowserComponents" "Frontend ownership boundaries" {
            include *
            autoLayout lr
        }
        component web "WebComponents" "Backend responsibilities, not an import graph" {
            include *
            autoLayout lr
        }
        component browser "OfflineAndWorkspace" "Durable operations, view ownership and local storage" {
            include vue workspace offline syncClient localStore typedApi web
            autoLayout lr
        }
        component web "RequestAndIdentity" "Admitted requests and canonical authorization" {
            include browser http api identity domain persistence db
            autoLayout lr
        }
        component web "DurableSync" "Operation ledger and authorized domain writes" {
            include browser http api sync identity domain persistence db
            autoLayout lr
        }
        component web "DocumentProcessing" "PDF and image ownership and restricted processing" {
            include api domain pdf media storage parser files images
            autoLayout lr
        }
        component web "PersistenceAndRecovery" "Canonical state, storage and restore" {
            include identity domain maintenance search enqueue persistence storage db files
            autoLayout lr
        }
        component web "MetadataLookup" "Explicit bibliographic lookups" {
            include browser http api lookup crossref openlibrary
            autoLayout lr
        }
        container prks "BackgroundProcessing" "Separate job worker, migration and transient children" {
            include operator web worker migrate parser db files
            autoLayout lr
        }

        styles {
            element "Person" {
                shape Person
                background #334155
                color #ffffff
            }
            element "Software System" {
                background #1d4ed8
                color #ffffff
            }
            element "Container" {
                background #2563eb
                color #ffffff
            }
            element "Component" {
                background #dbeafe
                color #172554
            }
            element "Database" {
                shape Cylinder
                background #0f766e
                color #ffffff
            }
            element "FileStorage" {
                background #0f766e
                color #ffffff
            }
            element "External" {
                background #64748b
                color #ffffff
            }
        }
    }

    configuration {
        scope softwaresystem
    }
}
