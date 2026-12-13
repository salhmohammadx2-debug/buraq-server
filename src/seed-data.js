// Seed data for the Buraq pilot backend.
// Regions: Egypt's 27 governorates and their main markazes/cities, from
// public knowledge. This is SEED data — the admin app owns it afterwards
// (activate regions, rename, add villages). Qena / Qus are the pilot.
// Only Qena governorate + Qus markaz start active; the admin activates more.
export const GOVERNORATES = [
  ['cairo', 'القاهرة', ['القاهرة', 'حلوان', 'المعادي', 'مدينة نصر', 'مصر الجديدة', 'عين شمس', 'المرج', 'السلام', 'المطرية', 'شبرا', 'الزيتون', 'التجمع الخامس', 'الشروق', 'بدر', '15 مايو', 'التبين', 'المقطم', 'دار السلام', 'البساتين']],
  ['giza', 'الجيزة', ['الجيزة', '6 أكتوبر', 'الشيخ زايد', 'إمبابة', 'فيصل', 'الهرم', 'بولاق الدكرور', 'العمرانية', 'العجوزة', 'الدقي', 'الوراق', 'أوسيم', 'كرداسة', 'البدرشين', 'العياط', 'الصف', 'أطفيح', 'منشأة القناطر', 'الواحات البحرية', 'حدائق أكتوبر']],
  ['qalyubia', 'القليوبية', ['بنها', 'شبرا الخيمة', 'قليوب', 'طوخ', 'الخانكة', 'شبين القناطر', 'القناطر الخيرية', 'كفر شكر', 'قها', 'العبور']],
  ['alexandria', 'الإسكندرية', ['الإسكندرية', 'برج العرب', 'العامرية', 'المنتزه', 'العجمي', 'أبو قير']],
  ['beheira', 'البحيرة', ['دمنهور', 'كفر الدوار', 'إيتاي البارود', 'أبو حمص', 'الدلنجات', 'كوم حمادة', 'حوش عيسى', 'شبراخيت', 'الرحمانية', 'المحمودية', 'رشيد', 'إدكو', 'أبو المطامير', 'وادي النطرون', 'النوبارية']],
  ['matrouh', 'مطروح', ['مرسى مطروح', 'الحمام', 'العلمين', 'الضبعة', 'سيدي براني', 'السلوم', 'سيوة', 'النجيلة']],
  ['damietta', 'دمياط', ['دمياط', 'دمياط الجديدة', 'رأس البر', 'كفر سعد', 'فارسكور', 'الزرقا', 'السرو', 'الروضة', 'عزبة البرج', 'كفر البطيخ']],
  ['dakahlia', 'الدقهلية', ['المنصورة', 'طلخا', 'دكرنس', 'المنزلة', 'ميت غمر', 'السنبلاوين', 'أجا', 'شربين', 'بلقاس', 'نبروه', 'الجمالية', 'المطرية', 'منية النصر', 'بني عبيد', 'تمي الأمديد', 'محلة دمنة', 'الكردي', 'ميت سلسيل', 'جمصة']],
  ['kafr-elsheikh', 'كفر الشيخ', ['كفر الشيخ', 'دسوق', 'فوه', 'مطوبس', 'سيدي سالم', 'قلين', 'بيلا', 'الحامول', 'بلطيم', 'مصيف بلطيم', 'الرياض', 'سيدي غازي', 'برج البرلس']],
  ['gharbia', 'الغربية', ['طنطا', 'المحلة الكبرى', 'زفتى', 'كفر الزيات', 'السنطة', 'سمنود', 'بسيون', 'قطور']],
  ['monufia', 'المنوفية', ['شبين الكوم', 'منوف', 'السادات', 'أشمون', 'الباجور', 'قويسنا', 'بركة السبع', 'تلا', 'الشهداء', 'سرس الليان']],
  ['sharqia', 'الشرقية', ['الزقازيق', 'العاشر من رمضان', 'بلبيس', 'منيا القمح', 'فاقوس', 'ههيا', 'أبو كبير', 'ديرب نجم', 'الإبراهيمية', 'كفر صقر', 'أولاد صقر', 'القرين', 'مشتول السوق', 'القنايات', 'الحسينية', 'صان الحجر', 'منشأة أبو عمر']],
  ['port-said', 'بورسعيد', ['بورسعيد', 'بورفؤاد', 'الزهور', 'الضواحي', 'العرب', 'المناخ', 'الشرق', 'الجنوب']],
  ['ismailia', 'الإسماعيلية', ['الإسماعيلية', 'فايد', 'القنطرة شرق', 'القنطرة غرب', 'التل الكبير', 'أبو صوير', 'القصاصين']],
  ['suez', 'السويس', ['السويس', 'الأربعين', 'فيصل', 'الجناين', 'عتاقة']],
  ['fayoum', 'الفيوم', ['الفيوم', 'سنورس', 'إطسا', 'طامية', 'أبشواي', 'يوسف الصديق']],
  ['beni-suef', 'بني سويف', ['بني سويف', 'الواسطى', 'ناصر', 'إهناسيا', 'ببا', 'سمسطا', 'الفشن', 'بني سويف الجديدة']],
  ['minya', 'المنيا', ['المنيا', 'المنيا الجديدة', 'ملوي', 'سمالوط', 'مطاي', 'بني مزار', 'مغاغة', 'العدوة', 'أبو قرقاص', 'دير مواس']],
  ['asyut', 'أسيوط', ['أسيوط', 'أسيوط الجديدة', 'ديروط', 'القوصية', 'منفلوط', 'أبو تيج', 'صدفا', 'الغنايم', 'ساحل سليم', 'البداري', 'أبنوب', 'الفتح']],
  ['sohag', 'سوهاج', ['سوهاج', 'أخميم', 'طهطا', 'جرجا', 'المنشاة', 'البلينا', 'دار السلام', 'ساقلتة', 'طما', 'المراغة', 'جهينة', 'العسيرات', 'الكوثر', 'سوهاج الجديدة']],
  ['qena', 'قنا', ['قنا', 'قوص', 'نجع حمادي', 'دشنا', 'فرشوط', 'الوقف', 'قفط', 'نقادة', 'أبو تشت', 'قنا الجديدة']],
  ['luxor', 'الأقصر', ['الأقصر', 'إسنا', 'أرمنت', 'الطود', 'الزينية', 'البياضية', 'القرنة', 'طيبة الجديدة']],
  ['aswan', 'أسوان', ['أسوان', 'إدفو', 'كوم أمبو', 'دراو', 'نصر النوبة', 'أسوان الجديدة', 'أبو سمبل', 'كلابشة']],
  ['red-sea', 'البحر الأحمر', ['الغردقة', 'سفاجا', 'القصير', 'مرسى علم', 'رأس غارب', 'حلايب', 'شلاتين', 'أبو رماد']],
  ['new-valley', 'الوادي الجديد', ['الخارجة', 'الداخلة', 'الفرافرة', 'باريس', 'بلاط']],
  ['north-sinai', 'شمال سيناء', ['العريش', 'رفح', 'الشيخ زويد', 'بئر العبد', 'الحسنة', 'نخل']],
  ['south-sinai', 'جنوب سيناء', ['الطور', 'شرم الشيخ', 'دهب', 'نويبع', 'سانت كاترين', 'رأس سدر', 'أبو رديس', 'أبو زنيمة']],
];


// Governorate capital coordinates (public knowledge) — used by the apps to
// match a GPS point to its governorate when the admin activates a whole
// governorate. Markaz coordinates are NOT invented here; only Qus (pilot)
// has field coordinates, others are added by the admin when known.
export const GOV_CENTERS = {
  cairo: [30.04, 31.24], giza: [30.01, 31.21], qalyubia: [30.47, 31.18],
  alexandria: [31.20, 29.92], beheira: [31.04, 30.47], matrouh: [31.35, 27.24],
  damietta: [31.42, 31.81], dakahlia: [31.04, 31.38], 'kafr-elsheikh': [31.11, 30.94],
  gharbia: [30.79, 31.00], monufia: [30.60, 30.99], sharqia: [30.59, 31.50],
  'port-said': [31.26, 32.30], ismailia: [30.60, 32.27], suez: [29.97, 32.55],
  fayoum: [29.31, 30.84], 'beni-suef': [29.07, 31.10], minya: [28.11, 30.75],
  asyut: [27.18, 31.18], sohag: [26.56, 31.69], qena: [26.16, 32.72],
  luxor: [25.69, 32.64], aswan: [24.09, 32.90], 'red-sea': [27.26, 33.81],
  'new-valley': [25.45, 30.55], 'north-sinai': [31.13, 33.80], 'south-sinai': [28.24, 33.62],
};

// Vehicle types. Fares are PLACEHOLDERS ONLY (fare_source='placeholder')
// until Saleh dictates real numbers from the admin app. Never present as final.
// 6 types: NO tumnaya entry exists yet — it is added from the admin app later.
// The covered Toyota (تويوتا) is EXCLUDED by Saleh's order (2026-12-13):
// shared is microbus only. It is never seeded again; existing databases
// keep their toyota rows deactivated (see RETIRED_VEHICLE_TYPE_KEYS and
// the boot migration in src/migrate.js) so old records stay readable.
export const VEHICLE_TYPES = [
  { key: 'tuk-tuk', name_ar: 'توك توك', section: 'ride', flag_fall: 10, per_km: 15 },
  { key: 'motorcycle', name_ar: 'موتوسيكل', section: 'ride', flag_fall: 12, per_km: 10 },
  { key: 'private-car', name_ar: 'ملاكي', section: 'ride', flag_fall: 20, per_km: 20 },
  { key: 'tricycle', name_ar: 'تروسيكل', section: 'shipping', flag_fall: 12, per_km: 15 },
  { key: 'quarter-truck', name_ar: 'ربع نقل', section: 'shipping', flag_fall: 25, per_km: 15 },
  { key: 'microbus', name_ar: 'ميكروباص', section: 'shared', flag_fall: 25, per_km: 15 },
];

// Vehicle types Saleh removed from service. A retired key is never an
// active/selectable/dispatchable type again — not via seed, registration,
// trip/shared creation, or the admin vehicle-type writes — while rows
// that already reference it (drivers, trips, fare rows) are preserved
// readable. Enforced in src/server.js + src/migrate.js.
export const RETIRED_VEHICLE_TYPE_KEYS = ['toyota'];

// LEGACY identifiers only — these demo drivers are NEVER seeded anymore.
// The list is kept solely so the boot migration (src/migrate.js) can recognise
// and delete the exact rows an old version seeded into an existing database.
// A row is treated as seeded demo only when ALL of these match: is_demo=1,
// phone IS NULL, and name + vehicle_type_key + plate exactly equal an entry
// below. Real registered drivers (is_demo=0, phone set) can never match.
export const LEGACY_DEMO_DRIVERS = [
  { name: 'أحمد محمود حسن', verified: 1, rating: 4.8, trips_count: 127, vehicle_type_key: 'tuk-tuk', vehicle_model: 'توك توك', plate: 'ق ن أ ٤١٢٧', lat: 25.9180, lng: 32.7600 },
  { name: 'محمد عبد الله', verified: 1, rating: 4.6, trips_count: 84, vehicle_type_key: 'tuk-tuk', vehicle_model: 'توك توك', plate: 'ق ن أ ٥٣٠١', lat: 25.9120, lng: 32.7680 },
  { name: 'خالد سيد علي', verified: 0, rating: 4.2, trips_count: 31, vehicle_type_key: 'motorcycle', vehicle_model: 'موتوسيكل', plate: 'ق ن ب ٧٧٤٥', lat: 25.9210, lng: 32.7550 },
  { name: 'حسن إبراهيم', verified: 1, rating: 4.9, trips_count: 203, vehicle_type_key: 'private-car', vehicle_model: 'ملاكي', plate: 'ق ن ج ٢١٠٩', lat: 25.9080, lng: 32.7700 },
  { name: 'سيد رمضان', verified: 0, rating: 4.4, trips_count: 52, vehicle_type_key: 'tricycle', vehicle_model: 'تروسيكل', plate: 'ق ن د ٣٣٨٨', lat: 25.9160, lng: 32.7520 },
];

// LEGACY identifiers only — never seeded anymore. Kept so the boot migration
// can delete the exact seeded posts (kind + title + body exact match) from
// existing databases. Real admin posts are untouched.
export const LEGACY_FEED_POSTS = [
  { kind: 'found_item', title: 'محفظة بني وُجدت في توك توك', body: 'وُجدت محفظة بني في توك توك بعد مشوار في قوص. صاحبها يتواصل مع الإدارة مع الدليل.' },
  { kind: 'news', title: 'أهلًا بكم في بُراق — قوص أولًا', body: 'بدأنا التجربة في مركز قوص بمحافظة قنا. الدفع كاش فقط، والأسعار بالعدّاد أرضية لا يُنزَل عنها.' },
];
