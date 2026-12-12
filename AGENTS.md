# AGENTS.md — فحص المركبات

تطبيق ويب عربي (RTL) يعمل دون خادم: HTML + CSS + JavaScript فقط، مع IndexedDB للبيانات وlocalStorage للإعدادات.

## التشغيل
```bash
cd /workspace/project && python3 -m http.server 12000 --bind 0.0.0.0 &
```
الروابط العامة: منفذ 12000 → `https://work-1-<env>.prod-runtime.all-hands.dev/`، ومنفذ 12001 → `https://work-2-<env>.prod-runtime.all-hands.dev/`.
بعد إعادة تشغيل البيئة يتوقف الخادم ويظهر 502 — أعد تشغيله.

## الملفات
- `index.html` — كل الواجهات داخل صفحة واحدة (`#viewVisit`, `#viewDiesel`, `#viewBuses`).
- `app.js` — التخزين (`idb`), معالجة الصور (`processImage`), الوحدات الثلاث, التصدير Excel/PDF.
- `app.css` — التنسيقات، بما فيها قواعد الطباعة.
- `vendor/` — jsPDF وhtml2canvas وSheetJS محليًا (بدون CDN).
- `manifest.webmanifest` — بيان PWA (RTL، standalone، اختصارات التبويبات).
- `sw.js` — عامل الخدمة (كاش الأصول + عمل كامل دون إنترنت).
- `icons/` — أيقونات التطبيق 192/512/maskable/apple-touch.
- `شيت_متابعة.xlsx` — الشيت الأصلي المرجعي.
- لا أسرار في الشيفرة: لا مفاتيح API ولا كلمات مرور ولا رموز وصول؛ التطبيق ثابت (بلا سيرفر وبلا خطوة بناء) ولا يقرأ `process.env`، ولا يوجد أي `fetch` خارجي (الخطوط فقط من Google Fonts). لا تُضِف `.env` إلى مجلد النشر لأنه يُخدَّم علنًا؛ `.gitignore` يستثني `.env` و`node_modules/` و`venv/`، و`.env.example` نموذج توثيقي بلا قيم.

## النموذج البياني
- `records` (الديزل): `{id, visitId?, type, typeName, plate, driver, station, date, liters, price, total, odometer, notes, photos[]}`.
- `inspections` (بيان الحافلات): `{id, visitId?, type, typeName, plate, driver, date, liters, dieselOdometer, items{key:ok|note|bad}, itemNotes{key}, itemPhotos{key:[photo]}, notes, photos[]}`.
- `photos`: `{id, blob, name, createdAt}` — الصور تُشار إليها بالمعرّف مع `thumb` (dataURL) داخل السجل.
- `vehicles` (المركبات): `{id, plate, plateKey, type, typeName, driver, notes, createdAt, updatedAt}`.
- `wash` (متابعة الغسيل): `{id, plate, plateKey, type, typeName, washTypes[], operations[], storage[], workers[], notes, washTime, user, createdAt, updatedAt}`. السجلات القديمة قد تحمل `washing` نصيًا بدل `workers`، و`operations`/`storage` نصًا بدل مصفوفة؛ تُقرأ جميعها كاحتياط (`washWorkersOf` و`washMultiOf`).
- `settings` في localStorage بمفتاح `diesel.settings.v2` (ترحيل تلقائي من `v1`).

## التبويبات
الترتيب في `.modulenav` (من اليمين لليسار): المركبات ← جولة الحافلة ← جرد الديزل ← بيان الحافلات ← متابعة الغسيل. الواجهة الافتراضية عند أول فتح «المركبات»، وبعدها يُستعاد آخر تبويب من `localStorage['diesel.view']` (`setView(localStorage.getItem('diesel.view') || 'fleet')`). لاحظ أن `diesel.view` مفتاح واجهة فقط وليس جزءًا من `diesel.settings.v2`.

## جولة الحافلة
ثلاث خطوات: «الحافلة والديزل» (اللوحة، السائق، الوقت + اللترات، السعر، العداد، صورة العداد، الملاحظات) ← «الفحص» الخارجي (20 بندًا، صورة لكل ضرر) ← «المراجعة» والحفظ. وقت الجولة تلقائي: `#visitDate` يتحدّث كل 30 ثانية ما لم يعدّله المستخدم (`visit.dateManual`)، وعند الحفظ يُسجَّل وقت الحفظ نفسه إلا إذا عُدّل يدويًا. المعرّفات: `#visitStep1..3`، أزرار `#visitNext1/2`، `#visitBack2/3`، `#visitSave`؛ `setVisitStep` يعمل على 1..3.
الحفظ يُنشئ سجل ديزل + بيان حالة مرتبطين بـ `visitId` نفسه.
- الأجزاء: `.vpart[data-vpart="<key>"]` — لا تستخدم `.part` (محجوز لنموذج بيان الحافلات).
- دوال أساسية: `resetVisitState`, `renderVisitParts`, `setVisitStep`, `saveVisit`, `renderTodayVisits`, `openVisitDetails`.
- `inspectionPhotosOf(record)` تجمع صور البيان + صور الأجزاء؛ استخدمها في الجداول والتصدير والنسخ الاحتياطي والحذف.
- `inspectionNoteText(record)` تدمج الملاحظات العامة مع ملاحظات الأجزاء.
- الحقلان المشتركان في الشاشات الثلاث (`#visitLiters`/`#liters`/`#inspLiters` و`#visitOdometer`/`#odometer`/`#inspOdometer`) بنفس التسمية «كمية الديزل (لتر)» و«قراءة العداد (كم)». بيان الحافلات يحفظ `liters`، والجولات تنسخ كمية الديزل والعداد إلى سجل البيان (`saveVisit`)، ويُعرضان في جدول البيان وعمودي التصدير و`buildBusesReport`. كمية الديزل في بيان الحافلات لا تُضاف تلقائيًا إلى جرد الديزل (تبقى لقطة البيان فقط).
- نموذج «بيان الحافلات» (`#partsGrid`) يدعم ملاحظة لكل بند: حالة المسودة في `inspectionDraft` (`status`, `notes`, `openKey`) و`buildPartsGrid()` تعيد الرسم، فيظهر `input.part-note` للبند المفتوح فقط ويختفي عند اختيار بند آخر (`.part.is-open`)، ويُحفظ في `record.itemNotes` عبر `inspectionItemNotes()`. `setInspEditing(record)` تستدعي `resetInspectionDraft(record)` وتعيد البناء، واختيار «سليم» يحذف ملاحظة البند. النقر على الحالة المختارة نفسها يفتح/يغلق الحقل (لأن `change` لا يُطلق عند إعادة اختيار نفس القيمة).

## بنود الفحص
`INSPECTION_ITEMS` (21 بندًا) هي المصدر الوحيد لبنود الفحص، بترتيب بيان الفحص:
مطابقة الوثائق، تجهيزات المقصورة، تجهيزات السلامة والطوارئ، الإضاءة، الفوانيس، الإشارة، المنبه الصوتي، المحرك، انبعاث الغازات، المكابح، التوجيه، التعليق، الإطارات، نقل الحركة، العادم، زجاج، مرايا، صاج، الأبواب، اكصدام، تجريح.
إضافة/حذف بند = تعديل المصفوفة فقط: `buildPartsGrid` (نموذج البيان)، `renderVisitParts` (الجولة)، `buildInspectionsHead` (رأس الجدول وأعمدته تُبنى ديناميكيًا)، وتقرير PDF (`reportItemWidth` + `reportItemLabel` يقسمان العنوان على سطرين) كلها تقرأ منها.
`reportItemWidth()` يوزّع عرض أعمدة تقرير PDF على 700px (بحد أدنى 33px)، وعند تجاوز 16 بندًا يُضاف الصنف `dense` إلى `.rpt-table` (خط رأس 6.2px). لا تستخدم `letter-spacing` سالبًا في رؤوس التقرير: html2canvas يقصّ آخر حرف في النص العربي.
المفاتيح القديمة (glass, body, scratch, bumper, lights, mirrors, signal) بقيت كما هي، والمفاتيح المضافة (engine, emissions, tires, doors, safety) تُعرض «سليم» في السجلات القديمة الناقصة وتُحفظ كما هي.

## المركبات (قائمة الأسطول)
وحدة رابعة `#viewFleet` لإدارة قائمة المركبات (حتى آلاف السجلات).
- استيراد من Excel/CSV عبر SheetJS (`vendor/xlsx.full.min.js`) — `importFleetFile` يقرأ أول ورقة، يتعرف على رؤوس الأعمدة (رقم الحافلة/النوع/السائق/ملاحظات)، ويقبل ملفًا بلا رؤوس (العمود الأول = اللوحة). يقبل أيضًا ملف **zip** (`fleetRowsFromUpload` + `readZipEntries`): يقرأ الفهرس المركزي ويستخرج كل مدخلاته المدعومة (`ZIP_ENTRY` = xlsx/xls/csv فقط، مع تجاهل `__MACOSX` والملفات المخفية و`Thumbs.db`) ثم يجمع صفوفها كلها في استيراد واحد. فك الضغط بـ `DecompressionStream('deflate-raw')` (طريقة 8) ونسخ مباشر (طريقة 0) — بلا مكتبة خارجية، ويفشل برسالة عربية واضحة عند غياب `DecompressionStream` أو عند zip64. **لا تُوسّع `ZIP_ENTRY` إلى txt/tsv**: ملف readme داخل الأرشيف يُقرأ كجدول ويضيف مركبة وهمية. و`isZipBuffer` يستثني امتدادات xlsx/xls/csv/txt/tsv من كشف zip لأن **ملف xlsx نفسه أرشيف zip داخليًا** (يبدأ بـ`PK`)، وإلا عُومل كأرشيف مركّب وفشل الاستيراد برسالة «لا يحتوي على ملفات مدعومة». «استعادة» النسخة الاحتياطية تقبل بدورها zip يحتوي ملف `json` واحدًا (`backupText`).
- التكرار يُمنع بمفتاح `plateKey` (تطبيع عربي: تشكيل/ألف/ياء/تاء مربوطة + حذف المسافات)، فالرفع المتكرر يحدّث بدل أن يضيف.
- `resolveVehicleType` يطابق النوع بالمعرّف أو الاسم أو كلمة مفتاحية؛ النوع المجهول يستخدم النوع الافتراضي ويُسجَّل نصه الأصلي في `notes`.
- الكتابة الجماعية عبر `idb.putMany` في معاملة واحدة (900 مركبة ≈ ثانية).
- الجدول يعرض 120 صفًا ثم «عرض المزيد»، والبحث/التصفية فورية على `state.vehicles`.
- `#visitPlate` يقترح مركبات (`renderVisitSuggest`) ويعبّئ النوع/السائق؛ حفظ الجولة يستدعي `upsertVehicle` فتضاف المركبة الجديدة تلقائيًا.
- زر «بدء جولة» في صف المركبة يفتح الجولة مع تعبئة اللوحة والسائق.
- `downloadFleetTemplate` / `exportFleet` يستخدمان SheetJS مباشرة (لا تمرّ عبر `buildXlsx`).
- الترتيب: `compareVehicles` = `order` ← ثم `typeRank` (كوتش، سيتي، تويوتا، فيات، ونش، شاحنة/تانك، ثم أي نوع آخر) ← ثم اللوحة أبجديًا. سعر اللتر أصبح إعدادًا عامًا واحدًا باسم «سعر اللتر» داخل `.topline` بجوار شريط التبويبات (`#globalPrice`, `.pricebar`) في كبسولة واحدة: العنوان فوق القيمة (`0.000 ر.س`) ويُحفظ في `state.settings.price` داخل نفس مفتاح `diesel.settings.v2`؛ لا توجد حقول سعر داخل نماذج الجولة أو جرد الديزل. `globalPrice()` هو المصدر الوحيد للتكلفة: `applyCurrentPrice()` يعيد حساب سعر وإجمالي كل سجل من السعر الحالي عند `refresh()`، لذلك تغيير السعر يُحدّث الجدول والمؤشرات والتصدير فورًا (القيم المخزّنة في IndexedDB تبقى لقطة تاريخية). ويُستخدم أيضًا في `updateTotal` و`visitTotals` و`saveRecord` (مع `state.editingPrice` عند تعديل عملية قديمة للحفاظ على سعرها). فلتر واحد لكل الشاشات: `.filterbar` داخل `.topline` (بحث + النوع + الحالة + التاريخ) يكتب في `state.filters` ويغذّي `filteredRecords()` و`filteredInspections()` و`filteredVehicles()` والتصدير؛ `.filterbar.is-active` و`.filter-toggle.active` يتحوّلان للأصفر أثناء الفلترة فقط، و`#gClear` (`clearFilters()`) يفكّ الفلتر. على ≤760px يُطوى الشريط خلف زر «فلتر» (`#filterToggle` + `.filterbar.open`)، و`#gStatus` يظهر في «بيان الحافلات» فقط، ومعه `#gItem` (كل البنود + البنود العشرون) و`#gItemStatus` (بها ملاحظة أو تلف «الافتراضي» / سليم / ملاحظة / تالف / أي حالة) في `state.filters.item` و`state.filters.itemStatus` — تصفية لكل بند على حدة داخل `filteredInspections()`.
فلتر الحالة **شامل**: «بها ملاحظات» يعرض أي بيان فيه بند واحد على الأقل «ملاحظة» (ولو كان فيه «تالف» كذلك)، و«بها أعطال» أي بيان فيه «تالف»، و«سليمة بالكامل» لا ملاحظة ولا تلف. لذلك قد لا تساوي أرقام الكروت عدد الصفوف: الكروت حصرية (كل بيان في خانة واحدة، ولهذا سُمّي «بها ملاحظات فقط»)، والفلتر بحثي. الخلايا المطابقة للفلتر تُبرز بالصنف `td.hit` (خلفية عنبرية) ليتضح أي بند حقّق الشرط. في «جولة الحافلة» زر «التالي: الفحص» لا يمنع الانتقال عند نقص رقم الحافلة أو كمية الديزل؛ يعرض `confirm()` بالحقول الناقصة ثم يكمل. وعند الحفظ تُحفظ الجولة بدون سجل ديزل إذا كانت الكمية صفرًا (`hasDiesel`)، ويظهر «لم يُسجّل» في المراجعة و«—» في جولات اليوم. أثناء الفلترة يضيف `syncFilterUI()` الصنف `body.is-filtering` (رأس كل `.data-table` يصير أصفر)، ويُظهر شارة `[data-clear-filter]` («مفلتر — فك الفلتر») في رأس جدولي السجلات والحافلات، ويكتب `[data-print-filter]` في ترويسة الطباعة، ويُبرز `filterSummary` في `.rpt-meta` داخل PDF. شريط `.topline` (التبويبات + «سعر اللتر») ملتصق أسفل الهيدر: `position:sticky; top:var(--sticky-top)`. القيمتان `--sticky-top` و`--sticky-offset` يحسبهما `syncStickyTop()` من ارتفاع `.topbar` و`.topline`، و`--sticky-offset` تُستخدم في `html{scroll-padding-top}` حتى لا يختفي المحتوى تحت الشريط عند `scrollIntoView`. `.wrap` يجب أن يبقى `display:flex;flex-direction:column` (لا grid) لأن عنصر الشبكة يتمدد داخل صفّه فقط فيتعطّل sticky. وفي الطباعة يُخفى `.topline` و`#welcomeBar`. `.card` بلا حشو داخلي؛ الحشو الأفقي يأتي من الحاويات: `.visit`, `.visit-list`, `.fleet-import`, `.fleet-kpis`, `.fleet-tools`, `.table-wrap`, `.empty-state`, `.import-result`, `#fleetMore` (18px، و14px عند ≤520px). أي حاوية جديدة داخل بطاقة لازم تحترم هذا وإلا التصق المحتوى بحد البطاقة. قائمة المركبات فيها عمود «م» = مسلسل العرض (يتابع عبر «المزيد» ويبدأ من 1 عند البحث/التصفية)، ويظهر على الجوال كشارة بجوار اللوحة. `FLEET_TYPE_RANK` يطابق أسماء الأنواع بـ regex بعد `normalizeArabic`، فيعمل مع أي تصنيفات يضيفها المستخدم. لا يوجد زر لنقل مركبة إلى آخر القائمة (أُزيل)؛ حقل `order` ما زال يُقرأ في `compareVehicles`، وزر «الترتيب الافتراضي» يعيد `order` إلى 0 لكل المركبات. الاستيراد يحافظ على `order` الموجود.

## متابعة الغسيل
وحدة خامسة `#viewWash` (تبويب «متابعة الغسيل» بجوار «بيان الحافلات»): شاشة إدخال ثم جدول النتائج أسفلها بالأعمدة: م، رقم الحافلة، نوع الغسيل، إدارة التشغيل، إدارة التخزين، القائم بالمهام، الملاحظات، وقت الغسيل.
- التخزين في مخزن IndexedDB جديد `wash` (`DB_VERSION = 4`)؛ السجل يحمل `type`/`typeName` المشتقين من اللوحة (`derivedType`) و`washTypes` (خارجي/داخلي/المقاعد/الستائر/خزان المياه/الحمام) و`user`/`updatedBy`، ويُستدعى `upsertVehicle` بعد الحفظ فتضاف الحافلة إلى قائمة المركبات تلقائيًا.
- النموذج `#washForm`: `#washPlate` (مع `#washTypeNote`)، `#washOps` (مجموعة Checkbox إدارة التشغيل)، `#washDept` (مجموعة Checkbox إدارة التخزين)، `#washWorker1..4` (القائم بالمهام، أربعة حقول متراصة لاحتمال أكثر من شخص)، `#washTime` (datetime-local تلقائي + زر `#washNow` + شارة `#washTimeHint`)، `#washTypes` (أزرار تبديل `external`/`internal`/`seats`/`curtains`/`waterTank`/`bathroom`)، `#washNotes`. الحفظ `saveWash` يتحقق من `can('add')` أو `can('edit')`، والتعديل `setWashEditing`، والتفريغ `resetWashForm`.
- وقت الغسيل تلقائي: `state.washTimeManual` و`startWashClock()` يحدّثان الحقل كل 30 ثانية ما لم يعدّله المستخدم؛ عند الحفظ يُستخدم الوقت الحالي إن كان تلقائيًا، ووقت الحقل إن عُدّل. زر «الآن» يعيده تلقائيًا، واختيار وقت من الحقل يحوّل الشارة إلى «يدوي».
- إدارة التشغيل وإدارة التخزين مجموعتا Checkbox (`#washOps`/`#washDept`) تُملآن من القيم السابقة وأسماء المستخدمين النشطين عبر `renderWashMultiAll`، ويمكن اختيار أكثر من قيمة؛ تُحفظ في `operations[]`/`storage[]` وتُعرض مجمّعة بفاصل «،» (`washMultiText`). القائم بالمهام أربعة حقول نصية متراصة تُحفظ في `workers[]` وتُعرض مجمّعة بفاصل «،» (`washWorkersText`)، وتُبحث أيضًا. السجلات القديمة التي تحمل `washing` أو `operations`/`storage` نصًا تُقرأ كاحتياط.
- الجدول `#washBody` بأزرار `wedit`/`wdelete` (محجوبة بـCSS حسب صلاحيتي `edit`/`delete`)، والبحث/التاريخ من `.filterbar` عبر `filteredWash()` (يشمل نوع الغسيل والإدارات)؛ يُخفى `#gType` في هذا التبويب وتُصفَّر `type/status/item` عند الدخول.
- التصدير: `washSheet` لـExcel (مع عمود المستخدم) و`buildWashReport` لـPDF بنفس الأعمدة، ويُضاف `wash` إلى `VIEW_EXPORT` و`exportViewExcel` و`exportPdf` و`exportExcel`. النسخ الاحتياطي/الاستعادة يشملان `payload.wash`.
- `pdfShell` يقبل الآن `dense` (افتراضيًا حسب عدد بنود الفحص) ويمرّره تقرير الغسيل بـ`false` لأن أعمدته قليلة.

## نوع المركبة مشتق تلقائيًا
لا يوجد اختيار للنوع في أي نموذج (جولة/ديزل/بيان حالة). `derivedType(plate)` يحدده بالترتيب:
1. نوع المركبة في قائمة المركبات (مطابقة `plateKey`).
2. كلمات مفتاحية في الاسم نفسه عبر `resolveVehicleType` (كوتش/سيتي/فيات/تويوتا/تانك/ونش).
3. أول نوع في الإعدادات.
تُعرض النتيجة كشريحة صغيرة تحت حقل اللوحة (`#visitTypeNote`, `#dieselTypeNote`, `#inspTypeNote`) مع مصدرها. عند تعديل سجل موجود يبقى نوعه الأصلي ما لم تتغير اللوحة.

## الاسم
اسم التطبيق الظاهر: **فحص المركبات** (`<title>`, `h1`, `application-name`, `apple-mobile-web-app-title`). أسماء ملفات التصدير تبدأ بـ «فحص-المركبات» / «تقرير-فحص-المركبات» / «نسخة-فحص-المركبات». أسماء وحدات IndexedDB ومفاتيح localStorage لم تتغير (`diesel-inventory`, `diesel.settings.v2`) حفاظًا على البيانات.

## قائمة الإعدادات والتحكم (الدرج الجانبي)
- كل أوامر التحكم في درج جانبي `#controlMenu` يفتح من **الحافة اليمنى**، ويُفتح بزر واحد في الطرف الأيمن من الشريط العلوي `#btnMenu` (قبل الشعار في DOM؛ على الشاشات <430px يظهر أيقونة فقط).
- داخل الدرج بند «تثبيت التطبيق» `#btnInstallApp` (بعد الإعدادات، بلا صلاحية خاصة، يُخفى إذا كان التطبيق مثبَّتًا) ويعمل بنفس منطق زر الإعدادات عبر `runInstall()`، ثم 9 بنود: بطاقة المستخدم الحالي `#userChip` ثم `#btnSettings` / `#btnUsers` / `#btnFleetImport` / `#btnPrint` / `#btnBackup` / `#btnRestore` / `#btnPdf` / `#btnExport` (بأصناف `.drawer-item`، و`is-primary` لتصدير Excel). «المستخدمون والصلاحيات» بند مستقل خارج الإعدادات ويُخفى لمن ليست له صلاحية `users` عبر `body[data-can-users="0"] #btnUsers`، ومُعالجه يعيد التحقق بـ`can('users')`.
- `openDrawer()`/`closeDrawer()` في `app.js`: خلفية معتمة `#drawerBackdrop`، إغلاق بـ Esc أو بالنقر على الخلفية أو زر الإغلاق أو بعد اختيار أي أمر، وقفل تمرير الصفحة عبر `body.drawer-open`. على ≤520px يصبح الدرج بعرض الشاشة.
- تصدير لكل تبويب: مجموعة `#viewExports` في أعلى شمال `.topline` (مدفوعة بـ`margin-inline-start:auto`) فيها زرَّان أيقونيان بفاصل 10px بينهما لمنع الخطأ في الاختيار، وكل زر يعرض أيقونة الصيغة + اختصارها (`.fmt-label`: «X» أو «PDF») + سهم أعلى `.up` يدل على التصدير: `#btnViewExcel` أخضر (`.xlsx` — `#15803d` على خلفية `#e7f7ec`) و`#btnViewPdf` أحمر (`.pdf` — `#b91c1c` على `#fdeaea`)، ارتفاعهما 36px وعرضهما تلقائي (70/83px تقريبًا)، وعلى ≤760px تُخفى أيقونة الصيغة ويبقى الاختصار والسهم. `#btnViewExcel` يصدّر بيانات التبويب الحالي عبر `exportViewExcel()`: المركبات → ورقة «المركبات» (`vehicleSheet`)، جولة الحافلة → «جولات الحافلات» (`filteredRecords().filter(r => r.visitId)`)، جرد الديزل → «جرد الديزل» + «ملخص الوحدات»، بيان الحافلات → «بيان الحافلات»، متابعة الغسيل → «متابعة الغسيل» (`washSheet`). `#btnViewPdf` ينادي `exportPdf(button)` فيختار المُولِّد حسب التبويب: `buildFleetReport` / `buildVisitReport` / `buildDieselReport` / `buildBusesReport` / `buildWashReport`. `renderViewExport()` تُحدّث `title`/`aria-label` من `VIEW_EXPORT` داخل `setView()`، وتُخفى المجموعة عبر `body[data-can-export="0"]`. أما تصدير الدرج `exportExcel()` و`exportPdf()` فيتبعان التبويب النشط أيضًا. بُني ملف Excel بمُولِّد `buildXlsx` المحلي: `dieselDetailSheet` / `dieselSummarySheet` / `inspectionSheet` / `vehicleSheet` / `washSheet`. خلايا التواريخ تُكتب كتواريخ Excel حقيقية (`xlsxDate` + `excelSerial`، نمط `dd/mm/yyyy hh:mm` ضمن `cellXfs` رقم 3) لتكون قابلة للترتيب والفلترة، والأرقام تُكتب كأرقام لا نصوص. كل ورقة `rightToLeft` مع تثبيت صف الرأس (`pane ySplit=1`) و`autoFilter` يستثني صف الإجمالي.
- الطباعة: `@media print` يخفي الدرج والخلفية، و`#btnPrint` يغلق الدرج قبل `window.print()` كي لا يُقتطع الناتج بسبب `overflow:hidden`.

## المستخدمون والصلاحيات
- التخزين: `localStorage['diesel.users.v1']` = `{ currentId, users: [{ id, name, role, pinHash, pinSalt, active, perms }], pinMigrated }` (مفتاح منفصل — لا تلمس `diesel.settings.v2`). الأرقام السرية تُخزَّن مشفّرة بـSHA-256 مملّح: `pinHash = sha256(pinSalt + ':' + pin)` عبر `hashPin()` (Web Crypto `crypto.subtle` مع بديل `sha256Bytes` يعمل على `file://`). الترحيل في `migratePins()`: أي `pin` نصي قديم يُحوَّل إلى `pinHash`/`pinSalt` ويُحذف.
- حساب «مدير النظام» محمي برقم ثابت مدمج: `ADMIN_USER_ID = 'u-owner'` و`ADMIN_PIN_HASH`/`ADMIN_PIN_SALT` تُتحقق في `verifyAdminPin()`، ولا تُخزَّن قيمة الرقم في المستودع. `normalizeUser` و`loadUsers` يفرضان في كل تحميل أن يكون دوره `admin` وصلاحياته كاملة وبصمته المدمجة (أي تعديل في `localStorage` يُلغى)، و`renderUserList` يعطّل تعديل رقمه أو دوره أو تعطيله أو حذفه. لتغيير الرقم استبدل القيمتين ببصمة `sha256(salt + ':' + pin)`.
- شاشة الدخول: `#lockScreen` بوابة موحّدة (`openGate` / `renderLockScreen` / `submitPin`). وضع `login` يعرض الحسابات المحلية غير الإدارية، وزر «إنشاء حساب جديد» `#lockCreate` (ينشئ دور `user` برقم سري خاص)، وزر «دخول مدير النظام» `#lockAdmin`. **لا توجد شاشة `setup` لمدير النظام**: رقمه مدمج دائمًا. مدير النظام يُقفل عند كل تحميل ويحتاج الرقم أو البصمة، بينما تُستعاد جلسة المستخدم العادي داخل التبويب عبر `sessionStorage['diesel.session.v1']`؛ `diesel.admin.v1` تبقى داخل الصفحة فقط، و`diesel.locked.v1` لقفل الشاشة اليدوي.
- `submitPin()` يتحقق من بصمة المستخدم أو من البصمة الإدارية المدمجة، وينشئ الحساب الجديد أو يعيّن رقمًا لحساب قديم بلا رقم (وضع `setup` للحسابات العادية فقط). أثناء ظهور البوابة تُعطَّل بقية الصفحة بـ`inert` عبر `setAppInert()`. الرقم السري من 6 أحرف على الأقل ويقبل الحروف والرموز (حتى 40)، ويُحفظ عند `change` على حقل `.user-pin` لا مع كل ضغطة مفتاح، ولا يُعرض أبدًا في الحقل (`value=""` + placeholder «•••• محفوظ»)، مع زر `[data-act="pin-clear"]` لإزالته. الرقم المعروف `Admin@2026` مرفوض عند إنشاء حساب أو تعيين رقم.
- الصلاحيات اثنتا عشرة، معرَّفة في `PERMS` ومجموعاتها في `PERM_GROUPS`: البيانات (`add`, `edit`, `delete`, `fleet`, `import`, `inspect`) — التقارير (`export`, `print`) — الإدارة (`price`, `settings`, `users`, `restore`). `inspect` («بيان الحافلات») تحكم نموذج «بيان حالة حافلة» وحفظه وتعديله (`saveInspection` و`iedit`)، وتُظهر البطاقة عبر `body[data-can-inspect]` مع استثناء CSS لـ`.card.entry.insp-entry`، وملاحظات «وضع المشاهدة» في شاشة البيان عبر `[data-when-inspect]`/`[data-when-view-inspect]` و`.view-note-insp`. صلاحية `price` تحكم تعديل «سعر اللتر» في الشريط العلوي: بدونها يصبح `#globalPrice` للقراءة فقط مع شارة `#priceLock` «للعرض فقط»، وأي محاولة تعديل تُرجِع القيمة وتظهر رسالة صلاحية (الحارس في `onPriceInput`، والحالة في `applyPermissions` عبر `body[data-can-price]`).
- الأدوار في `ROLES` قوالب جاهزة لملء الصلاحيات (بهذا الترتيب في القائمة): `admin` مدير — `fleet` مدير الأسطول — `supervisor` مشرف — `inspector` فاحص حافلات (بيان الحافلات فقط) — `user` مستخدم / فاحص (الدور الافتراضي للحسابات الجديدة: إضافة الجولات وبيانات الفحص) — `entry` مدخل بيانات — `tech` فني — `viewer` مشاهدة. تغيير دور المستخدم يعيد ضبط صلاحياته على قالب الدور، ولا يُعرض دور «مدير» في القائمة إطلاقًا.
- كل مستخدم يخزّن `perms` (كائن من 12 قيمة منطقية) داخل `diesel.users.v1`؛ `normalizeUser` يدمج المحفوظ فوق قالب الدور، فالمستخدم القديم بلا `perms` يأخذ قالب دوره تلقائيًا. `hasCustomPerms(user)` يقارن الصلاحيات بالقالب لإظهار شارة «مخصص»، و`permSummary(user)` يكتب ملخصًا نصيًا للصلاحيات.
- `can(action)` يقرأ `user.perms[action]` أولًا ثم قالب الدور. حماية: لا يمكن إزالة `users` من آخر مستخدم نشط يملكها (`activeUsersWithPerm`)، ولا تعطيل/حذف المستخدم الحالي أو آخر مدير نشط.
- `applyPermissions()` يضبط `body[data-can-add|edit|delete|settings|users|restore|export|print|fleet|import|price]`، وقواعد CSS في نهاية `app.css` تُخفي الأزرار الممنوعة (`[data-act="edit"|"delete"|"veh-del"]`, `#btnSettings`, `#btnRestore`, `#btnExport`, `#fleetAdd` …). كل معالج (تعديل/حذف مركبة أو سجل) يتحقق من `can()` أيضًا كطبقة ثانية.
- من ليست له `add` (دور «مشاهدة») تُخفى عنه نماذج الإدخال `.card.entry` و`.card.visit` ويظهر تنبيه `.view-note` «وضع المشاهدة»، وتُستبدل نصوص الحالات الفارغة عبر `[data-when-add]`/`[data-when-view]`؛ و`saveRecord`/`saveVisit`/`saveInspection`/`saveVehicle` ترفض الحفظ بـ`can('add')` (أو `can('edit')` في التعديل).
- شريط علوي: `#userChip` (اسم + دور) يفتح `#userDialog` لتبديل المستخدم؛ من له `pin` يُطلب رقمه عبر `#lockScreen` (وضع `switch`)، ومدير النظام يُتحقق رقمه من البصمة المدمجة. زر «قفل الشاشة» يضع `sessionStorage['diesel.locked.v1']` ويعيد القفل بعد إعادة التحميل حتى يُدخل الرقم.
- شريط ترحيب ثابت `#welcomeBar` أسفل الشريط العلوي (صورة رمزية + «مرحبًا، الاسم» + شارة الدور + زر «تسجيل الخروج» `#btnLogoutTop`)، ويتحدث عبر `renderUserChip()`. زر «تسجيل الخروج» `#btnLogout` في أسفل الدرج دائمًا. `logout()` يمسح جلسة التبويب ويفتح بوابة الدخول برسالة «تم تسجيل الخروج». بعد الفتح/التبديل تظهر رسالة «مرحبًا، الاسم».
- مجموعة «الإدارة» (`price`, `settings`, `users`, `restore`) للمدير فقط: `visiblePermKeys()` / `visiblePermGroups()` تُخفيها عن غير المدير، وعدّاد `perm-count` يُحسب على الصلاحيات الظاهرة، وحارس في معالج `change` يمنع تبديل أي صلاحية إدارية («صلاحيات الإدارة يحددها المدير فقط»). لا يوجد إلا حساب مدير نظام واحد (`u-owner`): لا يُعرض لغير المدير، ولا يُعرض دور «مدير» في قائمة الأدوار، وكل محاولة لمنحه أو تغيير دوره أو تعطيله أو حذفه أو تعديل رقمه أو صلاحياته تُرفض وتُعاد القيمة السابقة. «صلاحيات الدور» تحفظ صلاحيات الإدارة كما هي لغير المدير (`adminPermsOf`).
- صلاحيتان منفصلتان للمركبات: `fleet` («المركبات») تُظهر زر «إضافة مركبة» الفردي أسفل القائمة، و`import` («استيراد المركبات») تتحكم ببند الدرج «إضافة المركبات» `#btnFleetImport` ونافذة `#fleetImportDialog` (dropzone + `#fleetPick` + `#fleetTemplate` + خطوات الاستيراد). `body[data-can-import="0"]` تُخفي `#btnFleetImport` وعناصر الاستيراد وتُظهر `#fleetImportNote`، و`importFleetFile()` ترفض بدون `can('import')`. المجموع الآن 12 صلاحية.
- بطاقة «إضافة المركبات» لم تعد داخل `#viewFleet`؛ نُقلت إلى نافذة `#fleetImportDialog` (عرض `min(94vw,720px)`) تُفتح من بند الدرج `#btnFleetImport` عبر `openFleetImportDialog()`، وتُغلق بـ`closeFleetImportDialog()` من زر X أو «إغلاق» أو النقر على الخلفية أو Esc. فتحها ينقل العرض إلى «المركبات» (`setView('fleet')`)، وتبقى المعرّفات `#fleetDrop`/`#fleetFile`/`#fleetPick`/`#fleetTemplate`/`#fleetExport`/`#fleetResult` كما هي. نص الحالة الفارغة يوجّه إلى «إضافة المركبات» في القائمة.
- إدارة المستخدمين في نافذة مستقلة `#usersDialog` (عرض `min(94vw,560px)`) تُفتح من بند الدرج `#btnUsers`: ملخص `#usersSummary`، ثم كرت لكل مستخدم `.user-card` يحتوي الاسم والصورة الرمزية وشارات («أنت»/«مخصص»/«محمي»/«معطّل») ومفتاح التفعيل والدور وعدّاد الصلاحيات `perm-count` («12/12» للمدير) وزر «الصلاحيات»، ومعاينة دائمة `.perm-preview` بتسع شرائح `perm-chip.on|off` مجمّعة (البيانات/التقارير/الإدارة) الذي يفتح `.user-perms` (أعلى القسم صف `user-pin-row` فيه حقل الرقم السري وتلميح «اكتب رقمًا جديدًا ثم اضغط Enter»، ثم شبكة `[data-perm]` + «صلاحيات الدور» لإرجاع القالب). التعديلات تُحفظ فورًا (لا زر حفظ)، والكرت المفتوح يبقى مفتوحًا بعد إعادة الرسم عبر `data-open`. كرت مدير النظام يظهر عليه `.user-locked` ويُعطَّل فيه الرقم والدور والتفعيل والحذف والصلاحيات، ويبقى زر البصمة وحده فعالًا.
- إذا لم يتبقَّ للمستخدم أي أداة في الدرج يظهر `#drawerNote` «لا توجد أدوات متاحة لدورك الحالي».
- الإسناد: كل سجل جديد (ديزل، بيان فحص، جولة) يأخذ `user` = اسم المستخدم الحالي و`updatedBy` عند التعديل؛ يظهر في `title` خلية التاريخ وفي عمود «المستخدم» بتصدير Excel.

## الشعار
- الشعار ثابت: `<img id="brandLogo" src="icons/nogr-logo.png">` داخل `.logo.has-img` في الترويسة (ملف العلامة بخلفية شفافة مقصوصة، 210×101، ارتفاع 44px على الكمبيوتر و36px تحت 400px). لا يوجد أي تعديل للشعار من داخل التطبيق، ولا يُقرأ أي مفتاح شعار من التخزين.
- أيقونات التثبيت (`icons/icon-192.png`, `icon-512.png`, `icon-maskable-512.png`, `apple-touch-icon.png`) مولَّدة من نفس الشعار على خلفية بيضاء (الشعار 78% من الضلع الأطول، و55% للـ maskable)، و`sw.js` (VERSION=`v32`) يخزّن `icons/nogr-logo.png` ضمن SHELL ليعمل الشعار دون إنترنت.

## PWA والتثبيت
- `manifest.webmanifest`: `display: standalone`، `dir: rtl`، `start_url: ./`، اختصارات تفتح تبويبًا مباشرة عبر `?view=fleet|visit|diesel|buses` (يقرأها `init` قبل `setView`).
- `sw.js`: كاش باسم `fm-shell-<VERSION>`. التنقّل وملفات `html/css/js/webmanifest` تُجلب من الشبكة أولًا (مهلة 2.5s) ثم من الكاش، والأصول الأخرى (vendor، أيقونات، خطوط Google) من الكاش أولًا مع تحديث في الخلفية. عند تغيير قائمة `SHELL` ارفع `VERSION`.
- التسجيل في `setupPwa()` داخل `app.js` عند `load` (يُتخطى على `file://`).
- زر `#btnInstall` داخل نافذة «الإعدادات» (قسم «تثبيت التطبيق») لا في الشريط العلوي: يظهر دائمًا خارج وضع `standalone`، ويستخدم `beforeinstallprompt` إن وُجد وإلا يعرض خطوات المتصفح/iOS. في وضع `standalone` يُستبدل بشارة `#installState` «التطبيق مثبَّت على هذا الجهاز».
- عند تثبيت نسخة جديدة مع وجود متحكّم سابق يظهر تنبيه «تم تنزيل تحديث — أعد تحميل الصفحة».

## التجاوب (الجوال واللوحي)
- نقاط التوقف: 1080 (شبكة)، 760 (الجوال: عمود واحد، شريط أدوات أفقي قابل للتمرير، فلتر مطوي)، 640 (جدول → كروت بندين)، 520 (تبويبات قابلة للانكماش + تمرير أفقي)، 430 (تبويبات بسطرين بدون أيقونات، شريط سعر قابل للانكماش، كروت البنود بعمود واحد).
- على الجوال `.topbar` غير مثبّت (position:static) ويبقى `.topline` (التبويبات + السعر + الفلتر) مثبتًا أعلى الشاشة؛ `syncStickyTop()` يضبط `--sticky-top` على 0 تحت 760px.
- `env(safe-area-inset-*)` مضاف إلى `.topbar` و`.wrap` لشاشات iPhone ذات الحافة (viewport-fit=cover).
- `.modal` بحد أقصى `92dvh` مع تمرير داخلي؛ `.data-table` تتحول إلى كروت تعرض `data-label` قبل كل قيمة.

## الطباعة
`@media print` على A4 أفقية. جدول «بيان الحافلات» يتحول إلى `table-layout:fixed` بعرض 100% مع `col{width:auto}` وخط 8px حتى تدخل البنود الـ21 في الصفحة بدل أن تُقص. `.filter-chip` و`.filterbar` و`.pricebar` و`.topline` و`#welcomeBar` مخفية في الطباعة، و`[data-print-filter]` يظهر سطر «تصفية: …» فقط عند وجود فلتر.

## الاختبارات
Playwright + Python (ثبّتها بعد أي إعادة تشغيل للبيئة: `pip install playwright openpyxl pymupdf && python -m playwright install chromium`).
ملفات الاختبار في `/tmp` (test7 للجولة، test8 للتعديل/النسخ الاحتياطي/الحذف، test_reg للوحدات القديمة، test_auth_gate لبوابة الدخول ومدير النظام، test_wash_checkboxes لمتابعة الغسيل، test_fleet_import_dialog لنافذة إضافة المركبات) — شغّلها من جذر المشروع.

## تنبيهات
- الصور تُحفظ في IndexedDB؛ النسخ الاحتياطي JSON يتضمنها (بما فيها صور الأجزاء).
- تعديل بيان من نموذج «بيان الحافلات» يحافظ على `visitId` و`itemPhotos`، ويحذف صور الجزء عند تحويل حالته إلى «سليم».
- التصدير PDF يعتمد html2canvas (صفحة A4 أفقية بصورة)، فلا يحتوي طبقة نص قابلة للاستخراج. الترقيم يتم **لكل صفحة على حدة**: يُبنى تقرير كامل مرة لقياس ارتفاعات `.rpt-head`/`.rpt-kpis`/`thead`/`tfoot`/`.rpt-foot`، ثم تُقسَّم الصفوف إلى مجموعات بحسب `firstBudget`/`nextBudget` (ارتفاع الصفحة = 196mm محوّلة إلى px بعرض التقرير 1123px، ناقص حشو `.rpt` 56px)، ويُصيَّر كل جزء كصفحة مستقلة — لذلك لا يُقطع صف أبدًا ويُعاد رأس الجدول في كل صفحة مع «ص/ن» في التذييل. **لا تُفعّل `text-overflow:ellipsis` داخل خلايا التقرير**: html2canvas 1.4.1 يرسم النص المقصوص مزاحًا فوق العمود المجاور. الحل المعتمد `white-space:normal` + `overflow-wrap:anywhere` (نص يلتف داخل خليته) مع `fitCellText()` كشبكة أمان تقصّ ما يفيض. عرض الأعمدة يجب أن يكون مجموعها ≤ 1051px (1123 − حشو 36×2) وإلا خرج الجدول عن الصفحة؛ في «بيان الحافلات» أعمدة البنود 26px والرموز ✓/!/✗ بدل كلمات «سليم/ملاحظة/تالف» لتتسع الـ21 بندًا. خلايا رقم الوحدة/الحافلة تحمل الصنف `td.plate`: `white-space:nowrap` مع `fitOneLine()` التي تُصغّر خطّ الخلية وحدها (حتى 5.4px) حتى تدخل في سطر واحد، لأن أرقام اللوحات الطويلة (مثل «كوتش 10415 لوحة أ ص ب 9553») كانت تُلَفّ على سطرين. `fitCellText` تستثني `.plate` كي لا تُقصّ بـ«…».

## النشر على GitHub Pages (مسار فرعي)
- كل المسارات المحلية نسبية تبدأ بـ`./` (لا مسار مطلق يبدأ بـ`/`): `index.html` (`./app.css`, `./app.js`, `./manifest.webmanifest`, `./icons/…`, `./vendor/…`)، و`manifest.webmanifest` (`start_url`/`scope` = `./`، أيقونات `./icons/…`)، و`sw.js` (`SHELL` كلها `./…`).
- تسجيل عامل الخدمة في `app.js`: `navigator.serviceWorker.register('./sw.js', { scope: './' })` — نطاقه مجلد التطبيق لا جذر النطاق، فلا تتعارض نسخ على مسارات مختلفة.
- ملف `.nojekyll` موجود لمنع معالجة Jekyll على GitHub Pages.
- للاختبار محليًا على مسار فرعي: `mkdir -p /tmp/ghsite/inspection-vehicles-app && cp -r . /tmp/ghsite/inspection-vehicles-app` ثم `cd /tmp/ghsite && python3 -m http.server 12001` وافتح `http://127.0.0.1:12001/inspection-vehicles-app/`.

## الدخول بالبصمة (WebAuthn)
- يُخزَّن لكل مستخدم داخل `diesel.users.v1`: `bio = { id, rp, at }` حيث `id` = معرّف الاعتماد بترميز base64url، و`rp` = `location.hostname` لحظة التفعيل. `normalizeUser` يحفظ الحقل، و`bioOn(user)` يشترطه أن يطابق `rp` المضيف الحالي.
- التفعيل من بطاقة المستخدم: `[data-act="bio-toggle"]` ← يطلب الرقم السري عبر `askPin(user,'bio',…)` ← `bioRegister()` ينشئ اعتمادًا على المصادق المدمج (`authenticatorAttachment:'platform'`, `userVerification:'required'`) ← `bioVerify()` يفتح عبر `navigator.credentials.get` مع `allowCredentials`.
- شاشة الدخول: زر `#lockBio` يظهر في بوابة الدخول فقط إذا كان `bioOn(user)` و`bioCapable()` (أي `isUserVerifyingPlatformAuthenticatorAvailable()`)، بما في ذلك وضع «دخول مدير النظام» بعد تفعيل البصمة له.
- لا يُخزَّن أي سر في الاعتماد: لا مفاتيح خاصة ولا بصمات، فقط معرّف الاعتماد؛ والتحقق يجري داخل مصادق النظام. البصمة بديل عن إدخال الرقم وليست بديلًا عن التفعيل الأول: تفعيلها يتطلب الرقم السري (أو البصمة المدمجة للمدير).
- قيود المتصفح: يعمل فقط على HTTPS أو `localhost` — لا يعمل على `file://` ولا على عناوين IP (`bioHostValid()` يمنع ذلك). لذلك يعمل على GitHub Pages ونسخة المعاينة عبر `localhost`، ولا يظهر زر البصمة عند فتح الملف مباشرة.
- الرقم السري يبقى شرطًا للتفعيل وبديلًا للدخول؛ إزالة الرقم السري (`pin-clear`) تحذف `bio` تلقائيًا لمنع فقدان الوصول.
- `askPin` يقبل معامل `onCancel`، وزر `#lockCancel` يظهر في أوضاع التأكيد (غير `lock`) ويستدعي `cancelLock()`.
