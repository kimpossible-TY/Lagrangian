"""Fixed-source provenance only: private git copies, no Swift/app/runtime production."""
import copy
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
POLICY = Path('tools/flow-reader/native/runtime/backend-delivery.json')
# Snapshot the actual assembled input, then overlay only explicit delivery-owned working bytes.
INPUT = subprocess.check_output(['git','-C',str(ROOT),'rev-parse','HEAD'],text=True).strip()
CURRENT_CORRECTION = 'd98f6e98cd282450a47cf8ceea9d8fea59145cda'
CURRENT_BASE = 'f510fe32337b16906ef355f327e88a8d37fb1b94'
DOCS_CORRECTION = '72bd0b385d8d71ef4ad7f30d5067e9171493bc05'
DOCS_BASE = '7c98e620ea1480764ac536c578894bf2d12e6cd6'
CORRECTION = '338304a374bdd75ba76151a34bc8c284510ce725'
BASE = '09c5186bff1850b17f6e85fe2f3115153520bc94'
CHAT_BASE = '016734db869f8892bf2cd1e330be2fb4edda962f'
CHAT_CORRECTION = '8e57062ea768320c3fe64f266eb50f40f53d16c1'
RUNNER_CORRECTION = 'bb0123aedde56ec83117c217571a77bc7d6614d6'
FIXTURE_CORRECTION = '9ebe1fd44ef00ae4bec0565a7c7157586084a7cd'
REVIEW_CODE = '23513e74eb19b067746f1be5b774b4652e924852'
REVIEW_INPUT = 'ac9450d35c8725abfe625de79f1ab539ef8660ab'
REVIEW_DOCS = 'b8764fbaee9346a2f9ce0c6976b43029ccb8ea5e'
ANCHOR_DELIVERY = '54610a722f355d81bb79acf9dc2e681b7eac4ca9'
REPAIR3_CODE = '00f76c6a59dcfacebf950def09a45fa0c19a2404'
REPAIR3_DOCS = '876f646630f6e3b280621285578e12ca86f5a7b0'
REPAIR3_SWIFT = 'd994b652a1e9556058e5f3f0c10b74f7fb99f68d'
REPAIR3_REWORK_SWIFT = 'e345dbfa4de3b72787b3ec6510d2e531442a6fdb'
REPAIR3_C6_SWIFT = '693f2090373d0e3261d28ccd3837b81ec73b1f3b'
REPAIR3_C7_SWIFT = '41fc383c3e2c6e1339b1c9e6f7f425ca266e17e9'
REPAIR3_C8_SWIFT = 'ff6e024099ea14f79f9ca56d9ce8ea2067d67b54'
REPAIR3_C9A_SWIFT = '846a581dd0339ad24cd41023baa43a5b6ae3816a'
REPAIR3_C9B_SWIFT = 'bf7da60ff451801c4116fd43238214f410685b02'
REPAIR3_C10_SWIFT = 'a525249fc96d90289d4436536cda0d1868d4bbb0'
REPAIR3_C11_SWIFT = '96a1d1e584748726c7a699a2fd599dcb402592ae'
REPAIR3_C12_SWIFT = '6aa2ffd55ed75ec6abbd49abba33ad020baa05f2'
REPAIR3_C13_SWIFT = '1d23647c6c4410e29088bec367e6929039642995'
REPAIR3_C14_SWIFT = 'fc4306f0fe0fced54cd5c70d84b791bc1e2251f6'
REPAIR3_C15_SWIFT = 'fdd6f613f5451ecb2ac38660001c16833ee0c5ad'
FOOTNOTE_MERGE = '316417a79562efb6b6162a5802606b98ed4a35da'
PR31_MAC_AUTOUPDATE = 'e0259476cbeea2c0f7bb2977342ea860ac327236'
MINIMAL_REDESIGN_R04 = 'e1751f733772d57f00c0261d49d96a57ed1de57e'
MINIMAL_REDESIGN_R04_V3 = 'f17a02ba871159341b217cef2613a62882ca5e11'
MINIMAL_REDESIGN_R04_V4 = 'd055dba8948e684ba579ae7d5afb07386d482e72'
MINIMAL_REDESIGN_R04_V5 = 'c5c52ad95bf191b2af27885ca93c5bd7073756bb'
MINIMAL_REDESIGN_R04_V6 = 'd17337ed08594affb8df117bd21673881fa3fea9'
RELEASE_RETENTION = '36b05a6a8d6f0febba038e204eabad601a229ca4'
FLOW_READER_SELECTION = '86c8d12de6076dd1989d7981fad1b28a0870caf6'
PR32_MAC_UPDATER = 'edee107b243630d920d7efa8653bd22b7f6d10ea'
FLOW_READER_FOLLOWUP = 'ccb31c9b63741409d078ef0963ede12347dc63b2'
HOME_PDE_INTEGRATION = '40df486581d1b3d71cb7b421e2b85284e3cf9bf1'
XREF_INTEGRATION = 'c033eac8fcbf349cd7c711647e154c52c5bbbdad'
POSTREVIEW_CORRECTION = '44e0aa6f7efd3d08e4390bdc63924b5d60b268c3'
POSTREVIEW_MATH_CHUNK = '9942afbcf8d3860a3bb1ac5f5cffe4924fb78f88'
PR33_REREVIEW = 'd86c625fcb3a9554188309ca08351e8531f61c31'
NATIVE_MATH_RENDER_FIX = '767256c571085e7960b1de3e1c650820f27362af'
WEB_VIEWER_UNIFY = 'c45a45864e28c432021f094c47b581402a791903'
NATIVE_DESIGN_PARITY = '67c56a1b8c25cb1054f4d29ab7331427263d5da0'
TRANSIENT_OBJECT_CLASSIFICATION = 'e655167872306fb69d52c5371f09ab613e3a55ec'
PR34_REVIEW_FOLLOWUP = 'cb326c673abc33fe7e82161b2cfac9e9a8987567'
PR34_TIMEOUT_BUDGET = 'ec9b27ab6164771022cda7eeb700f9a2c3fb8f16'
PR34_THIRD_REVIEW = '085e209f13fb6d294b5588f3592566415a5a6271'
PR34_RESIZE_FIXTURE = '2feb566d6124214c8c40136ac351b13acf98fea9'
SOURCEMAP_TIMEOUT_RECOVERY = '4ec2e9b854bb2bd387b75ce0b7f7accb8774fb84'
PR35_MERGE_MAIN = 'fe335749e8185fc9c936a33b8871b5ca61cf0744'
PR3_DESIGN_PARITY_FIX = '9d38df676e731eb0c5a7f6e1188ee8c22f64a6e8'
PR36_SF1_LINK_HOVER = '118a4bb1a295477bcaf9c12980cd7811d4bb7a07'
UPDATER_DETECTION = '948d7121b94db8bb08b9c66b155e1761d24963a8'
READER_SIDENOTE_ZOOM = 'e20d008c4121cfc2d17579d0cc021004c629124a'
PARALLEL_DOWNLOAD_REVIEW = '6931d71723f6775e9a6a0aa5f288a57a4a1283d4'
UPDATER_SIGNAL_CLEANUP = '737702dea0ff3c52a453c398f6cf1df3e810e250'
UPDATER_SIGNAL_FORWARD = '4b961c55223703ca576fe687dd596520c4c7f056'
UPDATER_LAUNCH_WINDOW = '55b5852aa9faf353adbe2f569fed33e8ed234c77'
PR39_UNIFY_HOME = 'f67c32185009c70e3f9e36e264672fdd269f066d'
GCP_LINUX_RUST_CHECK_WORKFLOW = 'a045fda3d4b1526f4d1d3f1b7af97855773e6370'
PR40_MERGE_MAIN = 'a82961c448b1ff77b795679bf101cc7b7fd2ed80'
SOURCE_MAP_RECOVERY_CANCEL = '0c333269922638d897b932ba2e5f125b8925a5ab'
PR40_REVIEW_S1_S5 = '2b38c69dd9ca9626db45c9d0d356494bb0b229aa'
E20D008C_REVIEW_FIX = '78893f283425af8495e761c3c08cfec3a7d07919'
INLINE_ASK_FLOATING_CAPSULE = '9ec1d7101a4db17b3a4f8b2cc621b938f3d65845'
WEB_READER_ENDNOTES_NAV_FIX = 'b5df1094d9cb0a47d4796c55a54b265d0c76533b'
FOOTNOTE_MARGIN_ONLY_LAYOUT = 'a6c0d2d68036c5642dc03cebcc8cadda25a72778'
INLINE_ASK_STREAMING_UX_POLISH = 'ff5719c4d6571aeb1fdba0f6ca0d7cbbfb6457eb'
READER_HIGHLIGHT_ASYNC_SOURCEMAP = 'aa723d34a4bcee200535dadf1ebc3d964474bd47'
READER_HTML_RUST_KERNEL = '52b3dec37ba6cf60f0ed655de872a7fead415568'
HOMEPAGE_UX_INTEGRATION = '3611e9f1c372e99f7bd9e5ab74c5e325d57439f6'
HOMEPAGE_UX_REVIEW_FIX = '73c64b5f879a41e83a46a9ab32df0a814d8f2b04'
HOMEPAGE_REFRESH_DISCOVERY = 'e1ab55264aadc43cb9ed1df2cd54ea49017c93b7'
HOMEPAGE_SEARCH_WARMUP = '22f67f238bd7779d83ced871682647b7f2bcd377'
HOMEPAGE_NATIVE_METADATA_PARITY = 'c20497219493a9468314fd4cf3d1a5a21be541c1'
HOMEPAGE_READER_DESTINATIONS = '2063669474fe42a1bb27ef2e0e0ccc742359d390'
HOMEPAGE_SHARED_GRAPH = '0d47532781c2e08d9de8dddc83eb3e1550ad42e4'
HOMEPAGE_PUBLISHED_ANCHOR = '30a733992dbbfe13ee0085f364af0da10768fc7c'
HOMEPAGE_PDF_AND_WORKERS = '24332ccfd33bcfbd600eb7a028530dc11166a114'
HOMEPAGE_RAW_DELIMITERS = 'eddba3bde41c67659c60915cfdca71c5d83c24b9'
HOMEPAGE_GRAPH_ENTRY = 'a97a9e1a03d4b213031572ec4af5a6edb9afd7d5'
HOMEPAGE_SEARCH_MATCH_SPAN = '7a8f8c15c9d27f44d02552d2e0739f72f15e1a96'
HOMEPAGE_COMPILE_CANCELLATION = 'fd070877be29a13ef8facf67ad95aeb8494c7738'
HOMEPAGE_UPDATER_INVENTORY = 'abafefb06254f95876f8bac2b8ef1e193d0e1654'
HOMEPAGE_PREF_GRAPH = 'df04218f5601dbb557ab5d9904da0d2924f9bf0c'
HOMEPAGE_PROSE_PREF_GRAPH = '2337928375e93bfb76496f1f426e238667915736'
HOMEPAGE_PROSE_PREF_SPEC = 'c60afcfa7179036d6ecdf3d0ccdf99c623966e44'
HOMEPAGE_PROSE_PREF_CANVAS = '7c9cf5a13614b97d7788521a5b005af3aef8111d'
READER_LAYOUT_WARNINGS = 'cc10b6f74aa8bc540dfeb50cf36235beae318245'
READER_LAYOUT_SPEC = '5a991816048ba2d6b2eb7f5a68780f56aaabd085'
HOMEPAGE_GRAPH_EVENTS = '1ed4af4106e0f40ade0bede4ad05c7f3f1394797'
HOMEPAGE_GRAPH_GRID = 'a66619445becb3344f53284ad31e7a4f10c9335f'
HOMEPAGE_GRAPH_FOCUS = '2129a820d86b94fa91e171e0f1582a39d1eb570a'
READER_LAYOUT_FIDELITY = '5c794a7be30b847017bdaa168800089821c71909'
RESIDENT_READER_COMPILER = 'ef2a72806ef2f1ea0732ec86422c9d75412e9a87'
RESIDENT_READER_RECOVERY = '0f9dd1f9125c872d94cd7ffc00923466ed8dea9d'
RESIDENT_READER_VALIDATION = '0199ae550a136e67a873cde9813270956269b234'
RESIDENT_READER_RESPONSE_SCHEMA = '85082eacccc36f113650ad33acd5405cfe7f531d'
RESIDENT_READER_INPUT_COMPATIBILITY = 'a241747753e6fa34510094bd47612d879ed67c4b'
MACOS_READER_PROCESS_EXIT = 'a316d5153fa05fc1c487b563c724b6a0b3d7be7d'
RESIDENT_READER_ENGINE_IDENTITY = '4f4dfbb1bf2fbcbe6e77225079703f6624836dff'
COMPILER_TEARDOWN_TEST_HOOK = '5c1513e205415c2c02ea6f225fd62e3a87a64603'
RESIDENT_READER_COMPILER_PARITY = '4b0bbf62799738ec50d7e6ac6cc42c2f3de510e2'
CLI_READER_OVERLAY_ENTRY = 'c41a134180c4653f49dcefcaefd2d0c72d7538a9'
RESIDENT_READER_ALIAS_AND_FRAMING = 'd05edb44bbe4aa86ce093644d86e5b7fcac5a21e'
READER_COMPILER_ASSET_CACHE = '994bca67373326494bb7690093341aa3622fab0c'
INCREMENTAL_READER_SOURCE_MAP = 'bd91069ca8313d10e3df2173f83decbb82170f4b'
INCREMENTAL_READER_REVISIONS = 'a461699cc97da2d219c010fce728a993e12927b6'
EXTRACTED_SVG_LAYOUT = '502c9375a97ee1e7e9e8085e370a3ec7bebe1512'
COMPILER_DARWIN_EXIT = '269f0cf63fa76994589f0b8e7714b686132f929b'
RETIRE_READER_DEVICE_COMPILER = '0152ab9adfe4bca6da8b6133e4029edf93db807f'
READER_FLOW_DRAWER = '7682c681f2bc9bccb49c573aa243d5c67abf7b74'
PAGED_READER_CHROME = '5976e828dab1529a2969dc64346ddffceac5d016'
PAGED_READER_CHROME_FIXTURE = 'b1cf72436a2eff72bce6e300100b5d00a080d7a9'
PAGED_READER_CHROME_REVIEW_FIXES = '329410ca28da5cd4d59afbe3df7257c41619a055'
PAGED_READER_CHROME_DARK_FIXTURE = 'a81b378cd2d27bbec2af301ef303fe84690f4da4'
PAGED_READER_INTEGRATION = 'e88f78866789c1f245c4bc0c4036daca1ae0571c'
PAGED_FLOW_FIXTURE_RECOVERY = 'a376249683a21784b578cfbe2947227849abe5b8'
PAGED_FLOW_WORKSPACE_RESOLUTION = '4829924484138aa1e6344f1258d325301b502baf'
PAGED_FLOW_BROWSER_ACCEPTANCE = 'fe8ab5521521e529291cfa4d1326f109b21912c4'
PAGED_FLOW_DARK_JUMP = '724000299c2abefaee513c654fb9b8249bd1e53e'
PAGED_CHROME_ZOOM_REVIEW = 'bd7068992fc436edc370c917d8e0fb57031c6351'
PAGED_CHROME_RECOVERY_EVIDENCE = '83e8616a9e4b27b8dfd8b47e52e0d79b9dc779cc'
PAGED_REVIEW_CLOSEOUT = '57b3ffbe84e9f9e9ef5bb863fafcac940e6745fa'
PAGED_JUMP_CLEARANCE = '9dc129fe395bbc07cec9d23ce2b74878b4ae8d76'
PAGED_DOCUMENT_NAVIGATOR = '16b658d38b6082faea2ac0fbc8709d12cb164da6'
PAGED_READER_INDEPENDENT_FINDINGS = '17c538e6a5a7d1d2a0c161f62f0c81ffc9456d8b'
PAGED_COMPILER_PROOF_BASE = '0db255e86075d064a4c38322d0ec004942ed0ef5'
PAGED_COMPILER_PROOF = '1a857fbc768d2ec6757c6cd10c7b566235e2491a'
PAGED_INPUT_DESCRIPTOR_FIX = '141653c32c693af727a7189d24a7c85ec0870b19'
PAGED_FRAME_PROOF_BASE = '885ca13b7d620b517f8b80d0cf7c681f6251c424'
PAGED_FRAME_PROOF = 'b92565706b39a22780bbe70af3613aa3b8aa0829'
PAGED_FRAME_PROOF_OPENSPEC = '1681edfb029dc35726eaa9aa2ee461d13dac0445'
PAGED_FLOW_ORIGIN_BASE = '99a3dea764fbfce461e487c9ce6c8dd048b00237'
PAGED_FLOW_ORIGIN = '666a69dd6f14b186284980fc638dc8521ed9ffa3'
PAGED_FLOW_UTF8_BASE = '85518064c707ce8943ab09fa357210642799d37c'
PAGED_FLOW_UTF8_FIX = '564ae57643b4b0bbbd09c4e187589e398d19c096'
PAGED_FLOW_ARCHITECTURE_DOCS = 'a853534f85d83c332e0a57fc3cce10fbb35173b7'
PAGED_FLOW_UTF8_OPENSPEC = 'db6626cdeb71c7c4b609de341f74b80b27d6dd40'
# OpenSpec-only follow-ups after the Phase 8 origin diff; each binds changed blobs only.
PHASE8_SCOPE_CORRECTIONS = (
    '56a848fb721f34e0a40181de7e3661eebcf4cb5b',
    '69ba2d0582bd852ef60252f948a40a539220fcc6',
    'a2ea8a85e3daf20de9c552ce16a58c7b24944467',
    '53dc40a15a497fca95d5a386100a0840268fe4c3',
    'c63d7b5209f4713f7fe58adec6502ba93d83d577',
    '42233f948c648113823f264ebec512c2200b7a65',
    '7dec39e0847892f2445b741b2e129690dab7fbda',
    'df04a516d1357260ef048337dfff404647b75e7f',
    '99f84c9b6489c7984b9f1bf5fd9c199035d8c03f',
    'ca8ef1b4083ef7aa94edeb25a53ec7d41170f301',
    '2ab7ed6fd53b6137b8ba91e78a1368779b5b4ee0',
    '72a58e5773e2140700a874ef96f7c2c05e24999d',
)
# Paged delivery docs: the design record and its corrective re-binding commit.
UTF8_ENVELOPE_FIXTURE = 'a51c7840442d7164e0edf25e808bc1c178d5fe54'
READER_COMPILE_INPUT_FIXTURE = 'eb89ea66bc2fa4eecff6f53e1acbcd86a76994e6'
PAGED_DELIVERY_DOCS = 'c598cc9630f947192ffb766fd55764adbea1bf42'
PAGED_DELIVERY_DOCS_BASE = '37a0dcf366f00853d9dccc3db604ab0db853cca2'
PAGED_DELIVERY_REBIND = '76d5bc9f0cfa27b752c4efbe074dd15a85a3d427'
PAGED_DELIVERY_HISTORY = 'aaf0a9325f3a8526229d3dddb9165d0e284a8c99'
PAGED_DELIVERY_HISTORY_BASE = 'a427d5c847970bc051d9bec5e8f3a60e2cc982d8'
# Paged Flow protocol documentation revision and its fixed direct parent.
PAGED_FLOW_PROTOCOL_DOCS = '84d54ef03efd64de78406a5549e87800e3c5ca96'
PAGED_FLOW_PROTOCOL_DOCS_BASE = 'abb3c9c77a1b83803b5ce08a2bbdbbd16f864858'
# Later single-parent documentation corrections keep that exact direct parent.
PAGED_FLOW_PROTOCOL_ANCHOR = '32b9c85ffa1872352755197ce1c1aab17cb8fd91'
PAGED_FLOW_PROTOCOL_ANCHOR_BASE = 'da200f68e57e2e3d6f64e3615775fc124dc23424'
PAGED_FLOW_PROTOCOL_EVIDENCE = 'e90b70575467ade04b5ee52b9805f980c8a3481d'
# The evidence correction's own owner record keeps the exact direct parent.
PAGED_FLOW_PROTOCOL_RECOVERY = '36193365770afa53396ceaeeb2056ad871a4330a'
PAGED_FLOW_PROTOCOL_RECOVERY_BASE = 'f611b59b60de7aa1b2d5eb0c374e241674a69163'
# The fill-color/reverse-tracking documentation revision keeps that recovery
# record's own test commit as its exact direct parent.
PAGED_FLOW_PROTOCOL_FILL_COLOR = 'e85e034400ac254e9c4e6bc8a22df5760b551e58'
PAGED_GUI_POLICY = '8a3b3af514da559e878b1610d9f366cacd71b553'
INLINE_CHAT_EMPTY_RECORD = '8fba4ce67fc116ba78624bb70f1866f9fc6a8a77'
DELIVERY_BATCH_GIT_OPT = '0b47846c72ebbdc8f691acd746932047ecd21ccd'
PAGED_FLOW_PROTOCOL_FILL_COLOR_BASE = 'b7b19e8c72be65a8f85c72d90ad3d339a626a08b'
# Settings merge registrations live in sibling feature and main-line chains; a
# main descendant keeps the main record even though the feature registration is
# also an ancestor, while feature-only descendants keep the feature record.
CMT82_FEATURE_REGISTRATION = '2740c0bf13f7fd97acafbd01b296ee09ff6d0cce'
CMT82_FEATURE_MERGE = '3904c7c53a2fda85cc283eb0e312a94fe28cc032'
CMT82_FEATURE = 'f30fb198fcd1888b5d6dfd74e035d3077d7f63ac'
CMT82_MAIN_REGISTRATION = '0f39146dfa9378bf6ba64e19ab01fd65820027bb'
CMT82_MAIN_MERGE = '50309f1eea5f177717b7dba3f2625aeeae2727f3'
# A later main-line head that descends from both registrations; the feature
# registration must not add a second required record there.
CMT82_MAIN_DESCENDANT = '1d776ea38aa1a372e26f7344fe4f434deba250fb'
# Phase 8 merged CMT82 main, inheriting two delivery files byte-for-byte. Those
# paths stay bound by their own owner corrections instead of the feature scope.
PHASE8_INTEGRATION = 'a427d5c847970bc051d9bec5e8f3a60e2cc982d8'
CMT82_MAIN = '4337175746de6001dea44a75f7fc68f5ff033f8a'
CMT82_INHERITED_DELIVERY_PATHS = (
    'docs/tinymist/dev/native-reader-delivery.typ',
    'scripts/stage-native-reader-delivery.py',
)
spec = importlib.util.spec_from_file_location('native_source_binding', ROOT/'scripts/stage-native-reader-delivery.py')
owner = importlib.util.module_from_spec(spec); spec.loader.exec_module(owner)


class FixedSourceBinding(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory(prefix='native-source-binding-')
        cls.addClassCleanup(cls.temp.cleanup)
        cls.root = Path(cls.temp.name).resolve()/'checkout'
        cls.env = dict(os.environ, GIT_CONFIG_GLOBAL='/dev/null', GIT_CONFIG_NOSYSTEM='1',
            GIT_AUTHOR_NAME='Owned binding fixture', GIT_COMMITTER_NAME='Owned binding fixture',
            GIT_AUTHOR_EMAIL='binding-fixture@invalid', GIT_COMMITTER_EMAIL='binding-fixture@invalid')
        subprocess.run(['git','clone','--quiet','--shared','--no-checkout',str(ROOT),str(cls.root)],env=cls.env,check=True)
        cls.git('checkout','--quiet',INPUT)
        for name in owner.DELIVERY_SOURCE_PATHS:
            shutil.copy2(ROOT/name,cls.root/name)
        # Clean HEAD already contains these bytes. Commit only a real dirty
        # delivery overlay in this private clone; mutation tests still commit.
        cls.git('add','--all')
        if cls.git('diff','--cached','--name-only').strip():
            cls.commit()
        cls.fixed = cls.git('rev-parse','HEAD').strip()

    @classmethod
    def git(cls,*args):
        return subprocess.check_output(['git','-C',str(cls.root),'-c','core.hooksPath=/dev/null',*args],env=cls.env,text=True)

    @classmethod
    def git_bytes(cls,*args):
        return subprocess.check_output(['git','-C',str(cls.root),*args],env=cls.env)

    @classmethod
    def commit(cls):
        cls.git('add','--all');cls.git('commit','--quiet','-m','test: owned source binding fixture')

    def setUp(self):
        # Destructive restoration is restricted to this class's newly owned copy.
        self.assertTrue(self.root.is_relative_to(Path(self.temp.name).resolve()))
        self.assertNotEqual(self.root,ROOT)
        self.git('reset','--hard','--quiet',self.fixed);self.git('clean','-fd','--quiet')

    def metadata(self,change):
        p=self.root/POLICY;m=json.loads(p.read_text());change(m['sourceProvenance'])
        p.write_text(json.dumps(m,indent=2)+'\n');self.commit()

    def binding(self):return owner.integrated_sources(self.root)

    def latest_digest(self, binding, name):
        fixed = binding['fixedApplicationSources']
        prefix = json.loads(self.git('show', fixed['revision'] + ':' + str(POLICY)))['sourceProvenance']['ownerCorrections']
        corrections = binding['ownerCorrections']
        snapshots = [*corrections[:len(prefix)], fixed, *corrections[len(prefix):]]
        return next(f['sha256'] for c in reversed(snapshots) for f in c['files'] if f['path'] == name)

    def test_na19_fixed_snapshot_is_exact_and_not_head_delegation(self):
        binding = self.binding(); fixed = binding['fixedApplicationSources']
        self.assertEqual(fixed['revision'], '4bd6e0da0d529dafa9993ff8467cac4652bfa2ac')
        self.assertEqual(fixed['baseRevision'], DOCS_CORRECTION)
        expected = set(self.git('diff', '--no-renames', '--name-only', DOCS_CORRECTION, fixed['revision']).splitlines()) - set(owner.DELIVERY_SOURCE_PATHS)
        self.assertEqual({f['path'] for f in fixed['files']}, expected)
        for item in fixed['files']:
            self.assertEqual(item['sha256'], hashlib.sha256(self.git_bytes('show', fixed['revision'] + ':' + item['path'])).hexdigest())
            self.assertEqual(binding['files'][item['path']], self.latest_digest(binding, item['path']))
        for name in ['NativeAppDesign.swift', 'NativeBrandMark.swift', 'NativeFloatingCapsule.swift']:
            self.assertEqual(json.loads((self.root/'apps/macos/sources.json').read_text())['native'].count(name), 1)
        self.assertNotIn('apps/macos/FlowApp.swift', owner.DELIVERY_SOURCE_PATHS)

    def test_retained_runtime_requires_exact_original_manifest_and_source(self):
        manifest = dict(source=copy.deepcopy(owner.RETAINED_RUNTIME_SOURCE))
        owner.runtime_source_binding(manifest, owner.RETAINED_RUNTIME_MANIFEST, INPUT)
        for field in ['hash', 'revision', 'dirty', 'input']:
            altered = copy.deepcopy(manifest); digest = owner.RETAINED_RUNTIME_MANIFEST
            if field == 'hash': digest = '0' * 64
            elif field == 'revision': altered['source']['sourceSHA'] = 'f' * 40
            elif field == 'dirty': altered['source']['dirty'] = 'M source'
            else: altered['source']['sourceFiles'][0]['sha256'] = '0' * 64
            with self.subTest(field=field), self.assertRaises(ValueError):
                owner.runtime_source_binding(altered, digest, INPUT)

    def test_successor_registered_overlapping_chat_bytes_win(self):
        m = self.binding()
        correction = next(c for c in m['ownerCorrections'] if c['revision'] == CHAT_CORRECTION)
        self.assertEqual(correction['baseRevision'], CHAT_BASE)
        self.assertEqual({f['path'] for f in correction['files']}, set(self.git('diff','--no-renames','--name-only',CHAT_BASE,CHAT_CORRECTION).splitlines()))
        for item in correction['files']:
            self.assertEqual(item['baseSHA256'], hashlib.sha256(self.git_bytes('show', CHAT_BASE+':'+item['path'])).hexdigest() if self.git('ls-tree',CHAT_BASE,'--',item['path']).strip() else None)
            self.assertEqual(item['sha256'], hashlib.sha256(self.git_bytes('show',CHAT_CORRECTION+':'+item['path'])).hexdigest())
            self.assertEqual(m['files'][item['path']],self.latest_digest(m,item['path']))
        for name in ['NativeReaderChatView.swift','NativeReaderWindowController.swift']:
            path = 'apps/macos/'+name
            self.assertEqual(m['files'][path],hashlib.sha256((self.root/path).read_bytes()).hexdigest())

    def test_successor_missing_bad_base_digest_and_ancestry_reject(self):
        for kind in ['missing','base','digest','ancestry']:
            with self.subTest(kind=kind):
                self.setUp()
                def change(m):
                    c=next(c for c in m['ownerCorrections'] if c['revision']==CHAT_CORRECTION)
                    if kind=='missing':m['ownerCorrections'].remove(c)
                    elif kind=='base':c['baseRevision']=DOCS_BASE
                    elif kind=='digest':c['files'][0]['sha256']='0'*64
                    else:c['revision']=self.git('commit-tree',self.git('rev-parse','HEAD^{tree}').strip(),'-m','owned unrelated source').strip()
                self.metadata(change)
                with self.assertRaises((ValueError,subprocess.CalledProcessError)):self.binding()

    def test_fixed_owner_and_historical_bytes_are_distinct(self):
        m=self.binding();c=m['ownerCorrections'][0]
        self.assertEqual(c['revision'],CORRECTION);self.assertEqual(c['baseRevision'],BASE)
        self.assertEqual(len(c['files']),30)
        current=next(x for x in m['ownerCorrections'] if x['revision']==CURRENT_CORRECTION)
        self.assertEqual([x['revision'] for x in m['ownerCorrections']],[CORRECTION,'8744c1b3db0b494f2e36529df281be993ccf11b4','f510fe32337b16906ef355f327e88a8d37fb1b94',CURRENT_CORRECTION,DOCS_CORRECTION,CHAT_CORRECTION,RUNNER_CORRECTION,FIXTURE_CORRECTION,REVIEW_CODE,REVIEW_INPUT,REVIEW_DOCS,REPAIR3_CODE,REPAIR3_DOCS,REPAIR3_SWIFT,REPAIR3_REWORK_SWIFT,REPAIR3_C6_SWIFT,REPAIR3_C7_SWIFT,REPAIR3_C8_SWIFT,REPAIR3_C9A_SWIFT,REPAIR3_C9B_SWIFT,REPAIR3_C10_SWIFT,REPAIR3_C11_SWIFT,REPAIR3_C12_SWIFT,REPAIR3_C13_SWIFT,REPAIR3_C14_SWIFT,REPAIR3_C15_SWIFT,FOOTNOTE_MERGE,PR31_MAC_AUTOUPDATE,MINIMAL_REDESIGN_R04,MINIMAL_REDESIGN_R04_V3,MINIMAL_REDESIGN_R04_V4,MINIMAL_REDESIGN_R04_V5,MINIMAL_REDESIGN_R04_V6,RELEASE_RETENTION,FLOW_READER_SELECTION,PR32_MAC_UPDATER,FLOW_READER_FOLLOWUP,HOME_PDE_INTEGRATION,XREF_INTEGRATION,POSTREVIEW_CORRECTION,POSTREVIEW_MATH_CHUNK,PR33_REREVIEW,NATIVE_MATH_RENDER_FIX,WEB_VIEWER_UNIFY,NATIVE_DESIGN_PARITY,TRANSIENT_OBJECT_CLASSIFICATION,PR34_REVIEW_FOLLOWUP,PR34_TIMEOUT_BUDGET,PR34_THIRD_REVIEW,PR34_RESIZE_FIXTURE,SOURCEMAP_TIMEOUT_RECOVERY,PR35_MERGE_MAIN,PR3_DESIGN_PARITY_FIX,PR36_SF1_LINK_HOVER,UPDATER_DETECTION,READER_SIDENOTE_ZOOM,PARALLEL_DOWNLOAD_REVIEW,UPDATER_SIGNAL_CLEANUP,UPDATER_SIGNAL_FORWARD,UPDATER_LAUNCH_WINDOW,PR39_UNIFY_HOME,GCP_LINUX_RUST_CHECK_WORKFLOW,PR40_MERGE_MAIN,SOURCE_MAP_RECOVERY_CANCEL,PR40_REVIEW_S1_S5,E20D008C_REVIEW_FIX,INLINE_ASK_FLOATING_CAPSULE,WEB_READER_ENDNOTES_NAV_FIX,FOOTNOTE_MARGIN_ONLY_LAYOUT,INLINE_ASK_STREAMING_UX_POLISH,READER_HIGHLIGHT_ASYNC_SOURCEMAP,READER_HTML_RUST_KERNEL,HOMEPAGE_UX_INTEGRATION,HOMEPAGE_UX_REVIEW_FIX,HOMEPAGE_REFRESH_DISCOVERY,HOMEPAGE_SEARCH_WARMUP,HOMEPAGE_NATIVE_METADATA_PARITY,HOMEPAGE_READER_DESTINATIONS,HOMEPAGE_SHARED_GRAPH,HOMEPAGE_PUBLISHED_ANCHOR,HOMEPAGE_PDF_AND_WORKERS,HOMEPAGE_RAW_DELIMITERS,HOMEPAGE_GRAPH_ENTRY,HOMEPAGE_SEARCH_MATCH_SPAN,HOMEPAGE_COMPILE_CANCELLATION,HOMEPAGE_UPDATER_INVENTORY,HOMEPAGE_PREF_GRAPH,HOMEPAGE_PROSE_PREF_GRAPH,HOMEPAGE_PROSE_PREF_SPEC,HOMEPAGE_PROSE_PREF_CANVAS,READER_LAYOUT_WARNINGS,READER_LAYOUT_SPEC,READER_LAYOUT_FIDELITY,HOMEPAGE_GRAPH_FOCUS,HOMEPAGE_GRAPH_GRID,HOMEPAGE_GRAPH_EVENTS,RESIDENT_READER_COMPILER,RESIDENT_READER_RECOVERY,RESIDENT_READER_VALIDATION,RESIDENT_READER_RESPONSE_SCHEMA,RESIDENT_READER_INPUT_COMPATIBILITY,MACOS_READER_PROCESS_EXIT,RESIDENT_READER_ENGINE_IDENTITY,COMPILER_TEARDOWN_TEST_HOOK,RESIDENT_READER_COMPILER_PARITY,CLI_READER_OVERLAY_ENTRY,RESIDENT_READER_ALIAS_AND_FRAMING,READER_COMPILER_ASSET_CACHE,INCREMENTAL_READER_SOURCE_MAP,INCREMENTAL_READER_REVISIONS,EXTRACTED_SVG_LAYOUT,COMPILER_DARWIN_EXIT,RETIRE_READER_DEVICE_COMPILER,READER_FLOW_DRAWER,PAGED_READER_CHROME,PAGED_READER_CHROME_FIXTURE,PAGED_READER_CHROME_REVIEW_FIXES,PAGED_READER_CHROME_DARK_FIXTURE,PAGED_READER_INTEGRATION,PAGED_FLOW_FIXTURE_RECOVERY,PAGED_FLOW_WORKSPACE_RESOLUTION,PAGED_FLOW_BROWSER_ACCEPTANCE,PAGED_FLOW_DARK_JUMP,PAGED_CHROME_ZOOM_REVIEW,PAGED_CHROME_RECOVERY_EVIDENCE,PAGED_REVIEW_CLOSEOUT,PAGED_JUMP_CLEARANCE,PAGED_DOCUMENT_NAVIGATOR,PAGED_READER_INDEPENDENT_FINDINGS,PAGED_COMPILER_PROOF,PAGED_INPUT_DESCRIPTOR_FIX,PAGED_FRAME_PROOF,PAGED_FRAME_PROOF_OPENSPEC,PAGED_FLOW_ORIGIN,PAGED_FLOW_UTF8_FIX,PAGED_FLOW_ARCHITECTURE_DOCS,PAGED_FLOW_UTF8_OPENSPEC,*PHASE8_SCOPE_CORRECTIONS,UTF8_ENVELOPE_FIXTURE,READER_COMPILE_INPUT_FIXTURE,PAGED_DELIVERY_DOCS,PAGED_DELIVERY_REBIND,PAGED_DELIVERY_HISTORY,PAGED_FLOW_PROTOCOL_DOCS,PAGED_FLOW_PROTOCOL_ANCHOR,PAGED_FLOW_PROTOCOL_EVIDENCE,PAGED_FLOW_PROTOCOL_RECOVERY,PAGED_FLOW_PROTOCOL_FILL_COLOR,PAGED_GUI_POLICY,INLINE_CHAT_EMPTY_RECORD])
        for revision, count in [(POSTREVIEW_CORRECTION, 27), (POSTREVIEW_MATH_CHUNK, 2), (NATIVE_MATH_RENDER_FIX, 7), (NATIVE_DESIGN_PARITY, 21), (TRANSIENT_OBJECT_CLASSIFICATION, 7), (PR34_REVIEW_FOLLOWUP, 8), (PR34_TIMEOUT_BUDGET, 5), (PR34_THIRD_REVIEW, 5), (PR34_RESIZE_FIXTURE, 1), (SOURCEMAP_TIMEOUT_RECOVERY, 9), (PR35_MERGE_MAIN, 17), (PR3_DESIGN_PARITY_FIX, 13), (PR36_SF1_LINK_HOVER, 3), (UPDATER_DETECTION, 2), (READER_SIDENOTE_ZOOM, 13), (PARALLEL_DOWNLOAD_REVIEW, 1), (UPDATER_SIGNAL_CLEANUP, 3), (UPDATER_SIGNAL_FORWARD, 3), (UPDATER_LAUNCH_WINDOW, 3), (PR39_UNIFY_HOME, 21), (GCP_LINUX_RUST_CHECK_WORKFLOW, 1), (PR40_MERGE_MAIN, 33), (SOURCE_MAP_RECOVERY_CANCEL, 8), (PR40_REVIEW_S1_S5, 12), (E20D008C_REVIEW_FIX, 10), (INLINE_ASK_FLOATING_CAPSULE, 14), (WEB_READER_ENDNOTES_NAV_FIX, 9), (FOOTNOTE_MARGIN_ONLY_LAYOUT, 9), (INLINE_ASK_STREAMING_UX_POLISH, 13), (READER_HIGHLIGHT_ASYNC_SOURCEMAP, 23), (READER_HTML_RUST_KERNEL, 36), (HOMEPAGE_UX_INTEGRATION, 60), (HOMEPAGE_UX_REVIEW_FIX, 17), (HOMEPAGE_REFRESH_DISCOVERY, 12), (HOMEPAGE_SEARCH_WARMUP, 5), (HOMEPAGE_NATIVE_METADATA_PARITY, 6), (HOMEPAGE_READER_DESTINATIONS, 17), (HOMEPAGE_SHARED_GRAPH, 8), (HOMEPAGE_PUBLISHED_ANCHOR, 4), (HOMEPAGE_PDF_AND_WORKERS, 13), (HOMEPAGE_RAW_DELIMITERS, 5), (HOMEPAGE_GRAPH_ENTRY, 5), (HOMEPAGE_SEARCH_MATCH_SPAN, 4), (HOMEPAGE_COMPILE_CANCELLATION, 6), (HOMEPAGE_UPDATER_INVENTORY, 3), (HOMEPAGE_PREF_GRAPH, 11), (HOMEPAGE_PROSE_PREF_GRAPH, 12), (HOMEPAGE_PROSE_PREF_SPEC, 1), (HOMEPAGE_PROSE_PREF_CANVAS, 2), (READER_LAYOUT_WARNINGS, 2), (READER_LAYOUT_SPEC, 5), (READER_LAYOUT_FIDELITY, 7), (HOMEPAGE_GRAPH_FOCUS, 9), (HOMEPAGE_GRAPH_GRID, 2), (HOMEPAGE_GRAPH_EVENTS, 1), (RESIDENT_READER_COMPILER, 24), (RESIDENT_READER_RECOVERY, 7), (RESIDENT_READER_VALIDATION, 11), (RESIDENT_READER_RESPONSE_SCHEMA, 4), (RESIDENT_READER_INPUT_COMPATIBILITY, 4), (MACOS_READER_PROCESS_EXIT, 1), (RESIDENT_READER_ENGINE_IDENTITY, 4), (COMPILER_TEARDOWN_TEST_HOOK, 1), (RESIDENT_READER_COMPILER_PARITY, 6), (CLI_READER_OVERLAY_ENTRY, 1), (RESIDENT_READER_ALIAS_AND_FRAMING, 4), (READER_COMPILER_ASSET_CACHE, 2), (INCREMENTAL_READER_SOURCE_MAP, 17), (INCREMENTAL_READER_REVISIONS, 15), (EXTRACTED_SVG_LAYOUT, 2), (COMPILER_DARWIN_EXIT, 2), (RETIRE_READER_DEVICE_COMPILER, 55), (READER_FLOW_DRAWER, 26), (PAGED_READER_CHROME, 29), (PAGED_READER_CHROME_FIXTURE, 3), (PAGED_READER_CHROME_REVIEW_FIXES, 9), (PAGED_READER_CHROME_DARK_FIXTURE, 2), (PAGED_READER_INTEGRATION, 43), (PAGED_FLOW_FIXTURE_RECOVERY, 7), (PAGED_FLOW_WORKSPACE_RESOLUTION, 4), (PAGED_FLOW_BROWSER_ACCEPTANCE, 2), (PAGED_FLOW_DARK_JUMP, 1), (PAGED_CHROME_ZOOM_REVIEW, 1), (PAGED_CHROME_RECOVERY_EVIDENCE, 1), (PAGED_REVIEW_CLOSEOUT, 22), (PAGED_JUMP_CLEARANCE, 8), (PAGED_DOCUMENT_NAVIGATOR, 9), (PAGED_READER_INDEPENDENT_FINDINGS, 11), (PAGED_COMPILER_PROOF, 17), (PAGED_INPUT_DESCRIPTOR_FIX, 3), (UTF8_ENVELOPE_FIXTURE, 1), (READER_COMPILE_INPUT_FIXTURE, 1),
                        (PAGED_DELIVERY_DOCS, 1), (PAGED_DELIVERY_REBIND, 1), (PAGED_DELIVERY_HISTORY, 1),
                        (PAGED_FLOW_PROTOCOL_DOCS, 2), (PAGED_FLOW_PROTOCOL_ANCHOR, 1),
                        (PAGED_FLOW_PROTOCOL_EVIDENCE, 1), (PAGED_FLOW_PROTOCOL_RECOVERY, 1),
                        (PAGED_FLOW_PROTOCOL_FILL_COLOR, 1), (PAGED_GUI_POLICY, 2), (INLINE_CHAT_EMPTY_RECORD, 12)]:
            self.assertEqual(len(next(x for x in m['ownerCorrections'] if x['revision'] == revision)['files']), count)
        design_path = 'openspec/changes/reuse-paged-reader-chrome/design.md'
        for revision, base in ((PAGED_DELIVERY_DOCS, PAGED_DELIVERY_DOCS_BASE),
                               (PAGED_DELIVERY_REBIND, PAGED_DELIVERY_DOCS),
                               (PAGED_DELIVERY_HISTORY, PAGED_DELIVERY_HISTORY_BASE),
                               (PAGED_FLOW_PROTOCOL_ANCHOR, PAGED_FLOW_PROTOCOL_ANCHOR_BASE),
                               (PAGED_FLOW_PROTOCOL_EVIDENCE, PAGED_FLOW_PROTOCOL_ANCHOR),
                               (PAGED_FLOW_PROTOCOL_RECOVERY, PAGED_FLOW_PROTOCOL_RECOVERY_BASE),
                               (PAGED_FLOW_PROTOCOL_FILL_COLOR, PAGED_FLOW_PROTOCOL_FILL_COLOR_BASE)):
            correction = next(x for x in m['ownerCorrections'] if x['revision'] == revision)
            self.assertEqual(correction['baseRevision'], base)
            self.assertEqual(self.git('rev-parse', revision + '^').strip(), base)
            self.assertEqual(len(self.git('rev-list', '--parents', '-n', '1', revision).split()), 2)
            self.assertEqual([f['path'] for f in correction['files']], [design_path])
            item = correction['files'][0]
            self.assertEqual(item['baseSHA256'], hashlib.sha256(self.git_bytes('show', base + ':' + design_path)).hexdigest())
            self.assertEqual(item['sha256'], hashlib.sha256(self.git_bytes('show', revision + ':' + design_path)).hexdigest())
            self.assertNotEqual(item['baseSHA256'], item['sha256'])
            self.assertEqual(m['files'][design_path], self.latest_digest(m, design_path))
        self.assertEqual([x['revision'] for x in m['ownerCorrections'][-9:-2]],
                         [PAGED_DELIVERY_REBIND, PAGED_DELIVERY_HISTORY, PAGED_FLOW_PROTOCOL_DOCS,
                          PAGED_FLOW_PROTOCOL_ANCHOR, PAGED_FLOW_PROTOCOL_EVIDENCE,
                          PAGED_FLOW_PROTOCOL_RECOVERY, PAGED_FLOW_PROTOCOL_FILL_COLOR])
        spec_path = 'openspec/changes/reuse-paged-reader-chrome/specs/paged-preview-chrome/spec.md'
        protocol = next(x for x in m['ownerCorrections'] if x['revision'] == PAGED_FLOW_PROTOCOL_DOCS)
        self.assertEqual(protocol['baseRevision'], PAGED_FLOW_PROTOCOL_DOCS_BASE)
        self.assertEqual(self.git('rev-parse', PAGED_FLOW_PROTOCOL_DOCS + '^').strip(), PAGED_FLOW_PROTOCOL_DOCS_BASE)
        self.assertEqual([f['path'] for f in protocol['files']], [design_path, spec_path])
        for item in protocol['files']:
            for field, revision in (('baseSHA256', PAGED_FLOW_PROTOCOL_DOCS_BASE), ('sha256', PAGED_FLOW_PROTOCOL_DOCS)):
                self.assertEqual(item[field], hashlib.sha256(self.git_bytes('show', f'{revision}:{item["path"]}')).hexdigest())
            self.assertNotEqual(item['baseSHA256'], item['sha256'])
            self.assertEqual(m['files'][item['path']], self.latest_digest(m, item['path']))
        self.assertEqual([x['revision'] for x in m['ownerCorrections'][-6:-2]],
                         [PAGED_FLOW_PROTOCOL_ANCHOR, PAGED_FLOW_PROTOCOL_EVIDENCE,
                          PAGED_FLOW_PROTOCOL_RECOVERY, PAGED_FLOW_PROTOCOL_FILL_COLOR])
        self.assertEqual([[f['baseSHA256'], f['sha256']] for x in m['ownerCorrections'][-6:-2] for f in x['files']],
                         [['043d2e295c42b1a55851669761f620a0dfe55f7414c14a529556d84e12ab6b28',
                           '6de3c492b28dc2a8de60bd151f32c757758fa88bd996c47ca6972481df5d2cbf'],
                          ['6de3c492b28dc2a8de60bd151f32c757758fa88bd996c47ca6972481df5d2cbf',
                           '7af3a3745d1d58bedacbc778e5af3ba9242edb4f37730e925e013727ad9d16cb'],
                          ['7af3a3745d1d58bedacbc778e5af3ba9242edb4f37730e925e013727ad9d16cb',
                           '099853eedda1ca961005b84a3301c31425028b7d661af6663ff1c472a74c92fa'],
                          ['099853eedda1ca961005b84a3301c31425028b7d661af6663ff1c472a74c92fa',
                           '4b168ec60688a3a05e544c473c548ef023aad6715345756213e406b425a87edd']])
        self.assertEqual(current['baseRevision'],CURRENT_BASE)
        expected=set(self.git('diff','--no-renames','--name-only',CURRENT_BASE,CURRENT_CORRECTION).splitlines())
        self.assertEqual(len(expected),28);self.assertEqual({f['path'] for f in current['files']},expected)
        for item in current['files']:
            self.assertEqual(item['baseSHA256'],hashlib.sha256(self.git_bytes('show',CURRENT_BASE+':'+item['path'])).hexdigest())
            self.assertEqual(item['sha256'],hashlib.sha256(self.git_bytes('show',CURRENT_CORRECTION+':'+item['path'])).hexdigest())
            latest=next(f for x in reversed(m['ownerCorrections']) for f in x['files'] if f['path']==item['path'])
            self.assertEqual(m['files'][item['path']],self.latest_digest(m,item['path']))
        historical=json.loads(self.git('show','708ea0fd6ecb143ad4da27e149f16497fac8115a:'+str(POLICY)))['sourceProvenance']['ownerCorrections'][0]
        self.assertEqual([{k:v for k,v in f.items() if k!='overrides'} for f in c['files']],historical['files'])

        path='apps/macos/FlowApp.swift';item=next(f for f in c['files'] if f['path']==path)
        self.assertEqual(m['files'][path],self.latest_digest(m,path))
        self.assertNotEqual(item['sha256'],item['baseSHA256'])
        self.assertTrue(any(x['sha256']!=item['sha256'] for x in item['overrides']))
        gui=next(x for x in m['historicalSources'] if x['role']=='gui')
        self.assertNotEqual(gui['files'][path],m['files'][path])
        self.assertEqual(m['historicalBaseRevision'],'9b2dc87651eb16a809bb48dbe4539614cfe30d6a')
        self.assertNotIn('tests/flow-app/native-reader-app/test_original_pages.py',m['deliveryOwnedOverrides'])

    def test_paged_compiler_proof_binds_the_exact_phase_scope(self):
        binding = self.binding()
        correction = next(c for c in binding['ownerCorrections'] if c['revision'] == PAGED_COMPILER_PROOF)
        self.assertEqual(correction['baseRevision'], PAGED_COMPILER_PROOF_BASE)
        files = {item['path']: item for item in correction['files']}
        expected_paths = self.git(
            'diff', '--no-renames', '--name-only', PAGED_COMPILER_PROOF_BASE, PAGED_COMPILER_PROOF,
        ).splitlines()
        self.assertEqual(sorted(files), expected_paths)

        change = 'openspec/changes/reuse-paged-reader-chrome/'
        scope_path = change + 'scope.md'
        scope = self.git('show', f'{PAGED_COMPILER_PROOF}:{scope_path}')
        phase = scope.split('## 6. Compiler-evidence audit\n', 1)[1]
        phase_paths = {line.split('`')[1] for line in phase.splitlines() if line.startswith('- ')}
        delivery_paths = {str(POLICY), 'tests/flow-app/test_native_source_binding.py'}
        self.assertEqual(phase_paths, set(files) | delivery_paths)
        self.assertIsNone(files[scope_path]['baseSHA256'])
        self.assertIsNotNone(files[change + 'specs/paged-preview-chrome/spec.md']['baseSHA256'])

        for path, item in files.items():
            with self.subTest(path=path):
                fixed_bytes = self.git_bytes('show', f'{PAGED_COMPILER_PROOF}:{path}')
                self.assertEqual(item['sha256'], hashlib.sha256(fixed_bytes).hexdigest())
                self.assertEqual(binding['files'][path], self.latest_digest(binding, path))
        for path in delivery_paths:
            self.assertIn(path, binding['deliveryOwnedOverrides'])
            self.assertEqual(binding['files'][path], hashlib.sha256((self.root / path).read_bytes()).hexdigest())

    def test_paged_frame_proof_binds_worker_and_openspec_blobs(self):
        binding = self.binding()
        delivery_paths = {str(POLICY), 'tests/flow-app/test_native_source_binding.py'}
        scope_path = 'openspec/changes/reuse-paged-reader-chrome/scope.md'
        revised_paths = set()
        for base, revision, count in (
            (PAGED_FRAME_PROOF_BASE, PAGED_FRAME_PROOF, 21),
            (PAGED_FRAME_PROOF, PAGED_FRAME_PROOF_OPENSPEC, 5),
        ):
            with self.subTest(revision=revision):
                correction = next(c for c in binding['ownerCorrections'] if c['revision'] == revision)
                self.assertEqual(correction['baseRevision'], base)
                expected_paths = self.git('diff', '--no-renames', '--name-only', base, revision).splitlines()
                files = {item['path']: item for item in correction['files']}
                self.assertEqual(len(files), count)
                self.assertEqual(sorted(files), expected_paths)
                revised_paths.update(files)
                for path, item in files.items():
                    original = self.git_bytes('show', f'{base}:{path}')
                    fixed = self.git_bytes('show', f'{revision}:{path}')
                    self.assertEqual(item['baseSHA256'], hashlib.sha256(original).hexdigest())
                    self.assertEqual(item['sha256'], hashlib.sha256(fixed).hexdigest())
                    self.assertEqual(binding['files'][path], self.latest_digest(binding, path))

        scope = self.git('show', f'{PAGED_FRAME_PROOF_OPENSPEC}:{scope_path}')
        phase = scope.split('## 7. Frame proof review corrections\n', 1)[1]
        phase_paths = {line.split('`')[1] for line in phase.splitlines() if line.startswith('- ')}
        self.assertEqual(phase_paths, revised_paths | delivery_paths)
        for path in delivery_paths:
            self.assertIn(path, binding['deliveryOwnedOverrides'])
            head_bytes = self.git_bytes('show', f'HEAD:{path}')
            self.assertEqual(binding['files'][path], hashlib.sha256(head_bytes).hexdigest())

    def test_paged_flow_origin_binds_product_tests_and_openspec_blobs(self):
        binding = self.binding()
        correction = next(c for c in binding['ownerCorrections'] if c['revision'] == PAGED_FLOW_ORIGIN)
        self.assertEqual(correction['baseRevision'], PAGED_FLOW_ORIGIN_BASE)
        files = {item['path']: item for item in correction['files']}
        scope = self.git('show', f'{PAGED_FLOW_ORIGIN}:openspec/changes/reuse-paged-reader-chrome/scope.md')
        phase = scope.split('## 8. Committed review follow-up\n', 1)[1]
        paths = {line.split('`')[1] for line in phase.splitlines() if line.startswith('- ')}
        delivery_paths = {str(POLICY), 'tests/flow-app/test_native_source_binding.py'}
        self.assertEqual(set(files), paths - delivery_paths)
        self.assertEqual(sorted(files), self.git(
            'diff', '--no-renames', '--name-only', PAGED_FLOW_ORIGIN_BASE, PAGED_FLOW_ORIGIN,
        ).splitlines())
        for path, item in files.items():
            for field, revision in (('baseSHA256', PAGED_FLOW_ORIGIN_BASE), ('sha256', PAGED_FLOW_ORIGIN)):
                self.assertEqual(item[field], hashlib.sha256(self.git_bytes('show', f'{revision}:{path}')).hexdigest())
            self.assertEqual(binding['files'][path], self.latest_digest(binding, path))
        for path in delivery_paths:
            self.assertIn(path, binding['deliveryOwnedOverrides'])
            self.assertEqual(binding['files'][path], hashlib.sha256(self.git_bytes('show', f'HEAD:{path}')).hexdigest())

    def test_paged_flow_utf8_fix_docs_and_openspec_bind_exact_commits(self):
        binding = self.binding()
        expected = (
            (PAGED_FLOW_UTF8_BASE, PAGED_FLOW_UTF8_FIX, 2),
            (PAGED_FLOW_UTF8_FIX, PAGED_FLOW_ARCHITECTURE_DOCS, 2),
            (PAGED_FLOW_ARCHITECTURE_DOCS, PAGED_FLOW_UTF8_OPENSPEC, 2),
        )
        for base, revision, count in expected:
            with self.subTest(revision=revision):
                correction = next(c for c in binding['ownerCorrections'] if c['revision'] == revision)
                self.assertEqual(correction['baseRevision'], base)
                files = {item['path']: item for item in correction['files']}
                self.assertEqual(len(files), count)
                self.assertEqual(sorted(files), self.git(
                    'diff', '--no-renames', '--name-only', base, revision,
                ).splitlines())
                for path, item in files.items():
                    for field, rev in (('baseSHA256', base), ('sha256', revision)):
                        self.assertEqual(item[field], hashlib.sha256(self.git_bytes('show', f'{rev}:{path}')).hexdigest())
                    self.assertEqual(binding['files'][path], self.latest_digest(binding, path))

    def test_phase8_scope_matches_cumulative_origin_diff(self):
        # Committed review follow-up scope must enumerate exactly the paths the
        # Phase 8 candidate changed since the Phase 8 origin proof, with no
        # missing or extra entry. A candidate on the recorded integration
        # lineage keeps its full cumulative diff, including later commits; the
        # two delivery files inherited byte-for-byte from CMT82 main remain bound
        # by their own owner corrections instead of the feature's scope.
        base = '99a3dea764fbfce461e487c9ce6c8dd048b00237'

        def parents(revision):
            return subprocess.check_output([
                'git', '-C', str(ROOT), 'rev-list', '--parents', '-n', '1', revision,
            ], text=True).split()

        def is_ancestor(revision, candidate):
            return subprocess.run([
                'git', '-C', str(ROOT), 'merge-base', '--is-ancestor', revision, candidate,
            ]).returncode == 0

        def blob(revision, path):
            result = subprocess.run([
                'git', '-C', str(ROOT), 'rev-parse', '--verify', '-q',
                f'{revision}:{path}',
            ], capture_output=True, text=True)
            return result.stdout.strip() if result.returncode == 0 else None

        integrated = is_ancestor(PHASE8_INTEGRATION, 'HEAD')
        if integrated:
            target = 'HEAD'
        elif len(parents('HEAD')) > 2:
            target = 'HEAD^1'
        else:
            # Outside the integrated lineage preserve the existing two-parent
            # candidate rule for a follow-up recorded on a merge.
            target = 'HEAD^1^1' if len(parents('HEAD^1')) > 2 else 'HEAD'
        # Exclude only byte-identical inherited files. The two post-merge
        # policy files have a separate pinned inventory, outside Phase 8.
        inherited = set()
        if (is_ancestor(PHASE8_INTEGRATION, target)
                and is_ancestor(CMT82_MAIN, target)):
            inherited = {
                path for path in CMT82_INHERITED_DELIVERY_PATHS
                if blob(target, path) == blob(CMT82_MAIN, path)
            }
        if is_ancestor(PAGED_GUI_POLICY, target):
            for path in ('.github/acceptance/paged-reader.json', '.omb-runner-merge.json'):
                registered = blob(PAGED_GUI_POLICY, path)
                self.assertIsNotNone(registered)
                self.assertEqual(blob(target, path), registered, 'registered GUI policy drift: ' + path)
                inherited.add(path)
        if is_ancestor(INLINE_CHAT_EMPTY_RECORD, target):
            for path in (
                'openspec/changes/discard-empty-inline-chat/.openspec.yaml',
                'openspec/changes/discard-empty-inline-chat/design.md',
                'openspec/changes/discard-empty-inline-chat/proposal.md',
                'openspec/changes/discard-empty-inline-chat/specs/reader-paragraph-chat/spec.md',
                'openspec/changes/discard-empty-inline-chat/tasks.md',
                'tests/flow-app/native-reader-app/test_services.py',
                'tools/flow-reader/flow_reader/services/paragraph_chat.py',
                'tools/flow-reader/tests/paragraph-chat-browser.mjs',
                'tools/flow-reader/tests/terminal-browser.mjs',
                'tools/flow-reader/tests/test_paragraph_chat.mjs',
                'tools/flow-reader/tests/test_paragraph_chat.py',
                'tools/flow-reader/web/features/paragraph-chat/controller.js',
            ):
                registered = blob(INLINE_CHAT_EMPTY_RECORD, path)
                self.assertIsNotNone(registered)
                self.assertEqual(blob(target, path), registered, 'registered inline-chat drift: ' + path)
                inherited.add(path)
        if is_ancestor(DELIVERY_BATCH_GIT_OPT, target):
            path = 'scripts/stage-native-reader-delivery.py'
            registered = blob(DELIVERY_BATCH_GIT_OPT, path)
            self.assertIsNotNone(registered)
            self.assertEqual(blob(target, path), registered, 'registered delivery-opt drift: ' + path)
            inherited.add(path)
        actual = set(subprocess.check_output([
            'git', '-C', str(ROOT), 'diff', '--no-renames', '--name-only', base, target,
        ], text=True).splitlines()) - inherited
        scope = (ROOT/'openspec/changes/reuse-paged-reader-chrome/scope.md').read_text()
        phase = scope.split('## 8. Committed review follow-up\n', 1)[1]
        declared = {line.split('`')[1] for line in phase.splitlines() if line.startswith('- ')}
        self.assertEqual(len(declared), 31)
        self.assertEqual(sorted(declared - actual), [], 'Phase 8 scope lists paths absent from the Phase 8 candidate diff')
        self.assertEqual(sorted(actual - declared), [], 'Phase 8 candidate diff has paths outside Phase 8 scope')

    def test_docs_correction_has_exact_fixed_chain_and_bytes(self):
        m=self.binding();c=next(c for c in m['ownerCorrections'] if c['revision']==DOCS_CORRECTION)
        self.assertEqual(c['revision'],DOCS_CORRECTION)
        self.assertEqual(c['baseRevision'],DOCS_BASE)
        self.assertEqual(self.git('rev-parse',DOCS_CORRECTION+'^').strip(),DOCS_BASE)
        self.git('merge-base','--is-ancestor',CURRENT_CORRECTION,DOCS_BASE)
        self.git('merge-base','--is-ancestor',DOCS_CORRECTION,'HEAD')
        paths=self.git('diff','--no-renames','--name-only',DOCS_BASE,DOCS_CORRECTION).splitlines()
        self.assertEqual(paths,['docs/tinymist/dev/native-reader-app-contract.typ'])
        self.assertEqual([f['path'] for f in c['files']],paths)
        for item in c['files']:
            self.assertEqual(item['baseSHA256'],hashlib.sha256(self.git_bytes('show',DOCS_BASE+':'+item['path'])).hexdigest())
            self.assertEqual(item['sha256'],hashlib.sha256(self.git_bytes('show',DOCS_CORRECTION+':'+item['path'])).hexdigest())
            self.assertNotEqual(item['baseSHA256'],item['sha256'])
            self.assertEqual(m['files'][item['path']],self.latest_digest(m,item['path']))
        native=next(x for x in m['ownerCorrections'] if x['revision']==CURRENT_CORRECTION)
        self.assertEqual(len(native['files']),28)
        for item in native['files']:
            if item['path'].startswith('apps/macos/'):
                self.assertEqual(m['files'][item['path']],self.latest_digest(m,item['path']))

    def test_docs_correction_cannot_mix_or_hide_unregistered_bytes(self):
        for kind in ['swap','native-path','later-doc-drift']:
            with self.subTest(kind=kind):
                self.setUp()
                if kind=='later-doc-drift':
                    with (self.root/'docs/tinymist/dev/native-reader-app-contract.typ').open('a') as f:f.write('\n// owned unregistered docs drift\n')
                    self.commit()
                else:
                    def change(m):
                        item=next(c for c in m['ownerCorrections'] if c['revision']==DOCS_CORRECTION)['files'][0]
                        if kind=='swap':item['baseSHA256'],item['sha256']=item['sha256'],item['baseSHA256']
                        else:item['path']='apps/macos/NativeReaderSession.swift'
                    self.metadata(change)
                with self.assertRaises(ValueError):self.binding()

    def test_metadata_is_part_of_existing_source_binding(self):
        fields=owner.source_binding(self.root)
        self.assertEqual(fields[str(POLICY)],hashlib.sha256((self.root/POLICY).read_bytes()).hexdigest())
        self.assertEqual(fields['scripts/stage-native-reader-delivery.py'],hashlib.sha256((self.root/'scripts/stage-native-reader-delivery.py').read_bytes()).hexdigest())

    def test_dirty_current_source_fails(self):
        with (self.root/'apps/macos/FlowApp.swift').open('a') as f:f.write('\n// owned drift\n')
        with self.assertRaisesRegex(ValueError,'clean checkout'):self.binding()

    def test_committed_drift_cannot_be_accepted_by_old_correction(self):
        # The docs-only correction cannot grant any native-source authority.
        # Remove this exact historical entry, not a later native correction.
        self.metadata(lambda m:m['ownerCorrections'].remove(next(c for c in m['ownerCorrections'] if c['revision']==DOCS_CORRECTION)))
        with self.assertRaisesRegex(ValueError,'owner source drift'):self.binding()
        self.setUp()
        self.metadata(lambda m:m.update(ownerCorrections=[x for x in m['ownerCorrections'] if x['revision']!=CURRENT_CORRECTION]))
        with self.assertRaisesRegex(ValueError,'unregistered source changes'):self.binding()
        self.setUp()
        self.metadata(lambda m:m.update(ownerCorrections=m['ownerCorrections'][:1]))
        with self.assertRaisesRegex(ValueError,'unregistered source changes'):self.binding()
        self.setUp()
        with (self.root/'apps/macos/FlowApp.swift').open('a') as f:f.write('\n// owned newer source\n')
        self.commit()
        with self.assertRaisesRegex(ValueError,'owner source drift'):self.binding()

    def test_new_path_or_other_native_source_needs_explicit_registration(self):
        for name in ['apps/macos/UnregisteredOwner.swift','apps/macos/NativeReaderAccessibility.swift']:
            with self.subTest(path=name):
                self.setUp();p=self.root/name;p.write_text(p.read_text()+'\n// owned later change\n' if p.exists() else '// owned new source\n')
                self.commit()
                with self.assertRaisesRegex(ValueError,'unregistered source changes'):self.binding()

    def test_missing_registered_source_fails(self):
        (self.root/'apps/macos/FlowApp.swift').unlink();self.commit()
        with self.assertRaisesRegex(ValueError,'missing/escaping owner source'):self.binding()

    def test_deleted_delivery_owned_source_fails(self):
        (self.root / 'docs/dev-guide.md').unlink(); self.commit()
        with self.assertRaises(ValueError) as error:
            self.binding()
        self.assertEqual(str(error.exception), 'owner source must be one regular tracked file: docs/dev-guide.md')

    def test_registered_deletion_binds_absence_and_rejects_reappearance(self):
        name = 'apps/macos/CrossProjectReference.swift'
        base = self.git('rev-parse', 'HEAD').strip()
        before = hashlib.sha256((self.root / name).read_bytes()).hexdigest()
        (self.root / name).unlink(); self.commit()
        revision = self.git('rev-parse', 'HEAD').strip()
        self.metadata(lambda m: m['ownerCorrections'].append(dict(revision=revision,
            baseRevision=base, files=[dict(path=name, baseSHA256=before, sha256=None)])))
        binding = self.binding()
        self.assertIsNone(binding['files'][name])
        self.assertIsNone(binding['ownerCorrections'][-1]['files'][0]['sha256'])
        recreation_base = self.git('rev-parse', 'HEAD').strip()
        (self.root / name).write_text('# unexpected reappearance\n'); self.commit()
        with self.assertRaisesRegex(ValueError, 'deleted owner source reappeared'):
            self.binding()
        recreation = self.git('rev-parse', 'HEAD').strip()
        digest = hashlib.sha256((self.root / name).read_bytes()).hexdigest()
        self.metadata(lambda m: m['ownerCorrections'].append(dict(revision=recreation,
            baseRevision=recreation_base, files=[dict(path=name, baseSHA256=None, sha256=digest)])))
        self.assertEqual(self.binding()['files'][name], digest)

    def test_exact_paths_and_unique_inventory_are_required(self):
        for kind in ['missing','duplicate','extra','delivery-path','empty']:
            with self.subTest(kind=kind):
                self.setUp()
                def change(m):
                    files=m['ownerCorrections'][-1]['files']
                    if kind=='missing':files.pop()
                    elif kind=='duplicate':files.append(copy.deepcopy(files[0]))
                    elif kind=='extra':files.append({'path':'apps/macos/NativeReaderAccessibility.swift','baseSHA256':'0'*64,'sha256':'1'*64})
                    elif kind=='delivery-path':files.append({'path':'scripts/flow-app.py','baseSHA256':'0'*64,'sha256':'1'*64})
                    else:files.clear()
                self.metadata(change)
                with self.assertRaises(ValueError):self.binding()

    def test_original_corrected_or_rehashed_current_digest_mix_fails(self):
        for kind in ['swapped','corrected-as-original','rehash-current']:
            with self.subTest(kind=kind):
                self.setUp()
                if kind=='rehash-current':
                    with (self.root/'apps/macos/NativeReaderSession.swift').open('a') as f:f.write('\n// owned tamper\n')
                def change(m):
                    current=next(x for x in m['ownerCorrections'] if x['revision']==CURRENT_CORRECTION)
                    item=next(f for f in current['files'] if f['path']=='apps/macos/NativeReaderSession.swift')
                    if kind=='swapped':item['baseSHA256'],item['sha256']=item['sha256'],item['baseSHA256']
                    elif kind=='corrected-as-original':item['baseSHA256']=item['sha256']
                    else:item['sha256']=hashlib.sha256((self.root/item['path']).read_bytes()).hexdigest()
                self.metadata(change)
                with self.assertRaisesRegex(ValueError,'original/corrected digest mismatch'):self.binding()

    def test_nonancestor_owner_is_rejected(self):
        orphan=self.git('commit-tree',self.git('rev-parse','HEAD^{tree}').strip(),'-m','owned negative orphan').strip()
        self.metadata(lambda m:m['ownerCorrections'][0].update(revision=orphan))
        with self.assertRaises(ValueError):self.binding()

    def test_full_revisions_schema_and_baseline_are_required(self):
        for kind in ['short','HEAD','baseline','missing','duplicate-revision']:
            with self.subTest(kind=kind):
                self.setUp()
                def change(m):
                    if kind in ['short','HEAD']:m['ownerCorrections'][0]['revision']=CORRECTION[:8] if kind=='short' else 'HEAD'
                    elif kind=='baseline':m['baselineRevision']=CORRECTION
                    elif kind=='missing':m['ownerCorrections']=[]
                    else:m['ownerCorrections'].append(copy.deepcopy(m['ownerCorrections'][0]))
                self.metadata(change)
                with self.assertRaises(ValueError):self.binding()

    def test_explicit_delivery_edit_keeps_fixed_owner_bytes(self):
        p=self.root/'docs/tinymist/dev/native-reader-delivery.typ'
        p.write_text(p.read_text()+'\n// owned delivery correction\n');self.commit()
        m=self.binding();self.assertEqual(m['files'][str(p.relative_to(self.root))],hashlib.sha256(p.read_bytes()).hexdigest())
        self.assertEqual(m['ownerCorrections'][0]['revision'],CORRECTION)
        self.assertEqual([x['revision'] for x in m['ownerCorrections'][-11:]], [READER_COMPILE_INPUT_FIXTURE, PAGED_DELIVERY_DOCS, PAGED_DELIVERY_REBIND, PAGED_DELIVERY_HISTORY, PAGED_FLOW_PROTOCOL_DOCS, PAGED_FLOW_PROTOCOL_ANCHOR, PAGED_FLOW_PROTOCOL_EVIDENCE, PAGED_FLOW_PROTOCOL_RECOVERY, PAGED_FLOW_PROTOCOL_FILL_COLOR, PAGED_GUI_POLICY, INLINE_CHAT_EMPTY_RECORD])
        policy = m['ownerCorrections'][-2]
        self.assertEqual(policy['baseRevision'], '089eac1d93bfc5161c90ed49c7e33c74254744ea')
        self.assertEqual([f['path'] for f in policy['files']],
                         ['.github/acceptance/paged-reader.json', '.omb-runner-merge.json'])
        for item in policy['files']:
            self.assertIsNone(item['baseSHA256'])
            self.assertEqual(item['sha256'], hashlib.sha256(self.git_bytes('show', PAGED_GUI_POLICY + ':' + item['path'])).hexdigest())
            self.assertEqual(m['files'][item['path']], item['sha256'])
        self.assertIn('tests/flow-app/test_reader_bundle.py', owner.DELIVERY_SOURCE_PATHS)
        # Guide anchor corrections belong to the existing delivery owner.
        # Native correction inventory forbids these paths; exact HEAD blobs
        # still bind both canonical input and generated Markdown.
        guide_paths = {'docs/tinymist/flow-app.typ', 'docs/tinymist/flow-app.md'}
        self.assertEqual(set(self.git('diff', '--no-renames', '--name-only', ANCHOR_DELIVERY+'^', ANCHOR_DELIVERY).splitlines()), guide_paths)
        self.git('merge-base', '--is-ancestor', ANCHOR_DELIVERY, 'HEAD')
        for name in guide_paths:
            self.assertIn(name, owner.DELIVERY_SOURCE_PATHS)
            historical = hashlib.sha256(self.git_bytes('show', ANCHOR_DELIVERY+':'+name)).hexdigest()
            original = hashlib.sha256(self.git_bytes('show', ANCHOR_DELIVERY+'^:'+name)).hexdigest()
            self.assertNotEqual(historical, original)
            expected = hashlib.sha256(self.git_bytes('show', 'HEAD:'+name)).hexdigest()
            self.assertEqual(m['files'][name], expected)
            self.assertEqual(m['files'][name], hashlib.sha256((self.root/name).read_bytes()).hexdigest())
            self.assertNotEqual(expected, hashlib.sha256(self.git_bytes('show', ANCHOR_DELIVERY+'^:'+name)).hexdigest())
        self.assertFalse(any(f['path'] in guide_paths for c in m['ownerCorrections'] for f in c['files']))

        # Actual mixed commit: delivery bytes stay HEAD-owned and every other
        # path keeps its original and corrected fixed Git-object digest.
        correction=next(c for c in m['ownerCorrections'] if c['revision']==REVIEW_CODE)
        changes=set(self.git('diff','--no-renames','--name-only',correction['baseRevision'],REVIEW_CODE).splitlines())
        self.assertIn('scripts/flow-app.py',changes)
        self.assertEqual({f['path'] for f in correction['files']},changes-set(owner.DELIVERY_SOURCE_PATHS))
        for item in correction['files']:
            self.assertEqual(item['sha256'],hashlib.sha256(self.git_bytes('show',REVIEW_CODE+':'+item['path'])).hexdigest())
        self.assertEqual(m['files']['scripts/flow-app.py'],hashlib.sha256((self.root/'scripts/flow-app.py').read_bytes()).hexdigest())
        self.assertEqual(next(c for c in m['ownerCorrections'] if c['revision']==DOCS_CORRECTION)['baseRevision'],DOCS_BASE)

    def test_legal_guide_followup_preserves_historical_anchor_proof(self):
        for name, note in [('docs/tinymist/flow-app.typ', '\n// Legal delivery-owned guide follow-up.\n'),
                           ('docs/tinymist/flow-app.md', '\n<!-- Legal delivery-owned guide follow-up. -->\n')]:
            path = self.root/name
            path.write_text(path.read_text()+note)
        self.commit()
        current = self.binding()
        for name in ['docs/tinymist/flow-app.typ', 'docs/tinymist/flow-app.md']:
            self.assertEqual(current['files'][name], hashlib.sha256((self.root/name).read_bytes()).hexdigest())
            self.assertNotEqual(current['files'][name], hashlib.sha256(self.git_bytes('show', ANCHOR_DELIVERY+':'+name)).hexdigest())
        self.test_explicit_delivery_edit_keeps_fixed_owner_bytes()

    def test_added_file_needs_fixed_inventory_and_explicit_original_absence(self):
        before=self.git('rev-parse','HEAD').strip()
        name='owned-fixture-added-source.txt';path=self.root/name
        path.write_text('New file in an isolated mechanism fixture, not a production owner.\n')
        self.commit();fixed=self.git('rev-parse','HEAD').strip()
        with self.assertRaisesRegex(ValueError,'unregistered source changes'):self.binding()
        self.metadata(lambda m:m['ownerCorrections'].append({'revision':fixed,'baseRevision':before,
            'files':[{'path':name,'baseSHA256':None,'sha256':hashlib.sha256(path.read_bytes()).hexdigest()}]}))
        m=self.binding();self.assertEqual(m['files'][name],hashlib.sha256(path.read_bytes()).hexdigest())
        self.assertIsNone(m['ownerCorrections'][-1]['files'][0]['baseSHA256'])

    def test_cmt82_settings_registration_scope_selects_exact_chain(self):
        # A main-line descendant keeps the consolidated 50309f1e record even
        # though the feature registration is also an ancestor; a feature-only
        # descendant keeps the feature 3904c7c5 record.
        for tip, required, absent, both in (
                (CMT82_MAIN_REGISTRATION, (CMT82_MAIN_MERGE,), (CMT82_FEATURE_MERGE,), True),
                (CMT82_MAIN_DESCENDANT, (CMT82_MAIN_MERGE,), (CMT82_FEATURE_MERGE,), True),
                (CMT82_FEATURE, (CMT82_FEATURE_MERGE,), (CMT82_MAIN_MERGE,), False)):
            with self.subTest(tip=tip):
                self.setUp()
                self.git('checkout','--quiet',tip)
                self.git('merge-base','--is-ancestor',CMT82_FEATURE_REGISTRATION,tip)
                if both:
                    self.git('merge-base','--is-ancestor',CMT82_MAIN_REGISTRATION,tip)
                else:
                    with self.assertRaises(subprocess.CalledProcessError):
                        self.git('merge-base','--is-ancestor',CMT82_MAIN_REGISTRATION,tip)
                revisions=[c['revision'] for c in self.binding()['ownerCorrections']]
                for revision in required:
                    self.assertIn(revision,revisions)
                for revision in absent:
                    self.assertNotIn(revision,revisions)

    def test_cmt82_settings_registration_rejects_missing_and_altered_records(self):
        # Deleting or tampering with the full immutable record in either chain
        # fails closed before later correction application.
        for tip, merge in ((CMT82_MAIN_REGISTRATION, CMT82_MAIN_MERGE),
                           (CMT82_MAIN_DESCENDANT, CMT82_MAIN_MERGE),
                           (CMT82_FEATURE, CMT82_FEATURE_MERGE)):
            for kind in ('missing','digest'):
                with self.subTest(tip=tip, kind=kind):
                    self.setUp()
                    self.git('checkout','--quiet',tip)
                    before=json.loads((self.root/POLICY).read_text())['sourceProvenance']['ownerCorrections']
                    record=next(c for c in before if c['revision']==merge)
                    self.assertIn(record,before)
                    self.assertIn(merge,[c['revision'] for c in self.binding()['ownerCorrections']])
                    def change(m):
                        current=next(c for c in m['ownerCorrections'] if c['revision']==merge)
                        if kind=='missing':m['ownerCorrections'].remove(current)
                        else:current['files'][0]['sha256']='0'*64
                    self.metadata(change)
                    with self.assertRaisesRegex(ValueError,
                                                'ancestry-scoped owner correction missing: '+merge):
                        self.binding()

    def test_cmt82_settings_registration_preserves_historical_prefix_precedence(self):
        # Historical chain validation still reports drift before either chain's
        # ancestry-scoped inventory is consulted.
        for tip in (CMT82_MAIN_DESCENDANT, CMT82_FEATURE):
            with self.subTest(tip=tip):
                self.setUp()
                self.git('checkout','--quiet',tip)
                self.metadata(lambda m:m.update(ownerCorrections=m['ownerCorrections'][:1]))
                with self.assertRaisesRegex(ValueError,'unregistered source changes'):
                    self.binding()

    def test_cmt82_unrelated_current_main_needs_neither_legacy_record(self):
        self.setUp()
        for snapshot in (CMT82_FEATURE_REGISTRATION, CMT82_MAIN_REGISTRATION):
            with self.assertRaises(subprocess.CalledProcessError):
                self.git('merge-base','--is-ancestor',snapshot,self.fixed)
        revisions=[c['revision'] for c in self.binding()['ownerCorrections']]
        self.assertNotIn(CMT82_FEATURE_MERGE,revisions)
        self.assertNotIn(CMT82_MAIN_MERGE,revisions)




class RuntimeSigningBoundaryTests(unittest.TestCase):
    """Fake verified manifests/identity; real private copy and mutation counters. No Keychain."""
    def test_retained_certificate_rejected_before_copy_or_sign(self):
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);source=root/'source';(source/'runtime').mkdir(parents=True)
            (source/'runtime/runtime-manifest.json').write_text(json.dumps(dict(source=dict(sourceSHA=owner.RETAINED_RUNTIME_SOURCE['sourceSHA']))))
            m=dict(sourceRevision=CHAT_CORRECTION,signing='ad-hoc',entrypoints=dict(runtime='runtime',node='runtime/node'))
            original=(source/'runtime/runtime-manifest.json').read_bytes()
            with patch.object(owner,'verify',return_value=m),patch.object(owner.shutil,'copytree') as copied,patch.object(owner,'run',side_effect=ValueError('injected signer called')) as sign:
                with self.assertRaisesRegex(ValueError,'retained runtime.*ad-hoc'):
                    owner.copy_signed(source,root/'candidate','FAKE-CERTIFICATE-NO-KEYCHAIN')
                copied.assert_not_called();sign.assert_not_called()
            self.assertEqual(original,(source/'runtime/runtime-manifest.json').read_bytes());self.assertFalse((root/'candidate').exists())

    def test_retained_adhoc_copy_preserves_all_original_bytes(self):
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);source=root/'source';(source/'runtime').mkdir(parents=True)
            (source/'runtime/runtime-manifest.json').write_text(json.dumps(dict(source=dict(sourceSHA=owner.RETAINED_RUNTIME_SOURCE['sourceSHA']))))
            (source/'runtime/signed-node').write_bytes(b'fake signed immutable input')
            m=dict(sourceRevision=CHAT_CORRECTION,signing='ad-hoc',entrypoints=dict(runtime='runtime',node='runtime/signed-node'))
            original=owner.inventory(source)
            with patch.object(owner,'verify',return_value=m),patch.object(owner,'run') as sign:
                owner.copy_signed(source,root/'candidate','-',development=True);sign.assert_not_called()
            self.assertEqual(owner.inventory(source),original);self.assertEqual(owner.inventory(root/'candidate'),original)

    def test_current_source_runtime_keeps_private_certificate_resigning_path(self):
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);source=root/'source';(source/'runtime').mkdir(parents=True)
            (source/'runtime/runtime-manifest.json').write_text(json.dumps(dict(source=dict(sourceSHA=CHAT_CORRECTION))))
            m=dict(sourceRevision=CHAT_CORRECTION,signing='ad-hoc',entrypoints=dict(runtime='runtime',node='runtime/node'))
            original=owner.inventory(source)
            with patch.object(owner,'verify',return_value=m),patch.object(owner,'run') as commands,patch.object(owner,'sign_images',return_value=[]):
                owner.copy_signed(source,root/'candidate','FAKE-CERTIFICATE-NO-KEYCHAIN')
                self.assertTrue(any('--sign' in list(map(str,c.args[0])) for c in commands.call_args_list))
            self.assertEqual(owner.inventory(source),original)


if __name__=='__main__':unittest.main()
