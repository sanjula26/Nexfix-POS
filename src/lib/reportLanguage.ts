import { useEffect, useState } from 'react';

export type ReportLanguage = 'en' | 'si';

const translations: Record<string, string> = {
  'Reports': 'වාර්තා',
  'Profit & Loss Summary': 'ලාභ හා අලාභ සාරාංශය',
  'Period summary of recorded bill sales, POS-recorded gross profit, recorded operating expenses and the resulting operating profit.': 'තෝරාගත් කාලයේ බිල් විකුණුම්, POS හි සටහන් වූ දළ ලාභය, මෙහෙයුම් වියදම් සහ අවසාන මෙහෙයුම් ලාභය පෙන්වයි.',
  'Net operating result = saved sale.profit minus saved POS expenses. Sales use the saved bill total (tax-inclusive). This operational report excludes unrecorded costs, payroll not entered as expenses, depreciation, financing, tax adjustments and later refund cost changes. It is not a statutory or audited profit-and-loss statement. Gross profit is the POS-recorded sale profit; it is not recomputed from current product cost.': 'ශුද්ධ මෙහෙයුම් ප්‍රතිඵලය = POS හි සුරක්ෂිත sale.profit අගයෙන් සුරක්ෂිත වියදම් අඩු කිරීමයි. විකුණුම් සඳහා බිල්පතේ බදු ඇතුළත් එකතුව භාවිතා කරයි. සටහන් නොකළ වියදම්, වියදම් ලෙස ඇතුළත් නොකළ වැටුප්, ක්ෂයවීම්, මූල්‍ය ගාස්තු, බදු සංශෝධන සහ පසුව සිදුවන ආපසු ගෙවීම්වල පිරිවැය වෙනස්කම් මෙයට ඇතුළත් නොවේ. මෙය නීතිමය හෝ විගණනය කළ මූල්‍ය ප්‍රකාශනයක් නොවේ. දළ ලාභය යනු POS හි සුරක්ෂිත ලාභයයි; වත්මන් භාණ්ඩ පිරිවැයෙන් නැවත ගණනය නොකරයි.',
  'Section': 'අංශය', 'Date': 'දිනය', 'Bills': 'බිල්පත්', 'Selected period': 'තෝරාගත් කාලය', 'Daily': 'දෛනික',
  'Sales (Bill Total)': 'විකුණුම් (බිල් එකතුව)', 'Recorded Gross Profit': 'වාර්තාගත දළ ලාභය',
  'Operating Expenses': 'මෙහෙයුම් වියදම්', 'Net Operating Result': 'ශුද්ධ මෙහෙයුම් ප්‍රතිඵලය',
  'Gross Margin %': 'දළ ලාභ ප්‍රතිශතය', 'Net Margin %': 'ශුද්ධ ලාභ ප්‍රතිශතය',
  'Sales by date, product, invoice and customer returns': 'දිනය, භාණ්ඩය, ඉන්වොයිසිය සහ පාරිභෝගික ආපසු භාරදීම් අනුව විකුණුම්',
  'Current stock, expiry, receiving and product movement': 'වත්මන් තොගය, කල් ඉකුත්වීම, ලැබීම් සහ භාණ්ඩ චලනය',
  'Gross profit based on recorded sale line costs and prices': 'විකුණුම් පේළිවල සුරක්ෂිත පිරිවැය සහ මිල මත ගණනය කළ දළ ලාභය',
  'Customers, categories, expenses and supplier activity': 'පාරිභෝගිකයින්, කාණ්ඩ, වියදම් සහ සැපයුම්කරු ක්‍රියාකාරකම්',
  'Repair operations, device warranty, cash sessions, expenses and customer credit': 'අලුත්වැඩියා කටයුතු, උපාංග වගකීම්, මුදල් සැසි, වියදම් සහ පාරිභෝගික ණය',
  'Daily sales totals for a selected date range': 'තෝරාගත් දින පරාසයේ දෛනික විකුණුම් එකතුව',
  'Quantity, sales value and cost by product': 'භාණ්ඩය අනුව ප්‍රමාණය, විකුණුම් වටිනාකම සහ පිරිවැය',
  'Bills, units, sales and recorded profit by cashier': 'කැෂියර් අනුව බිල්පත්, ඒකක, විකුණුම් සහ වාර්තාගත ලාභය',
  'Gross profit grouped by product': 'භාණ්ඩය අනුව දළ ලාභය',
  'Recorded profit grouped by sale date': 'විකුණුම් දිනය අනුව වාර්තාගත ලාභය',
  'Recorded gross profit less recorded shop expenses, with daily breakdown': 'වාර්තාගත දළ ලාභයෙන් සාප්පු වියදම් අඩු කර දෛනිකව පෙන්වයි',
  'Charts and trends for the selected reporting period': 'තෝරාගත් වාර්තා කාලයේ ප්‍රස්ථාර සහ ප්‍රවණතා',
  'Review expenses, categories and payment methods': 'වියදම්, කාණ්ඩ සහ ගෙවීම් ක්‍රම පරීක්ෂා කරන්න',
  'Recorded POS actions by date, user, action and entity': 'දිනය, පරිශීලකයා, ක්‍රියාව සහ අයිතමය අනුව POS ක්‍රියාකාරකම්',
  'Customer': 'පාරිභෝගිකයා', 'Supplier': 'සැපයුම්කරු', 'Cashier': 'කැෂියර්', 'Payment Method': 'ගෙවීම් ක්‍රමය',
  'Status': 'තත්ත්වය', 'Bill No': 'බිල් අංකය', 'Invoice': 'ඉන්වොයිසිය', 'Invoice Date': 'ඉන්වොයිසි දිනය',
  'Amount': 'මුදල', 'Quantity': 'ප්‍රමාණය', 'Description': 'විස්තරය', 'Category': 'කාණ්ඩය',
  'Reference': 'යොමුව', 'Recorded By': 'සටහන් කළේ', 'Collected By': 'මුදල් ලබාගත්තේ',
  'Outstanding': 'හිඟ මුදල', 'Refund Amount': 'ආපසු ගෙවූ මුදල', 'Net Sales': 'ශුද්ධ විකුණුම්',
  'Gross Sales': 'මුළු විකුණුම්', 'Average Bill': 'සාමාන්‍ය බිල්පත', 'Units': 'ඒකක',
  'Days Since Invoice': 'ඉන්වොයිසියෙන් ගතවූ දින', 'Warranty Expires': 'වගකීම අවසන් වන දිනය',
  'IMEI': 'IMEI', 'Serial': 'අනුක්‍රමික අංකය', 'Branch Ref': 'ශාඛා යොමුව',
 'Reports & Analytics': 'වාර්තා සහ විශ්ලේෂණය', 'Report Center': 'වාර්තා මධ්‍යස්ථානය',
  'Choose a section to open the report or business records you need.': 'අවශ්‍ය වාර්තාව හෝ ව්‍යාපාරික තොරතුරු විවෘත කිරීමට කොටසක් තෝරන්න.',
  'Sales Reports': 'විකුණුම් වාර්තා', 'Profit Reports': 'ලාභ වාර්තා', 'Stock Reports': 'තොග වාර්තා',
  'More Reports': 'අනෙකුත් වාර්තා', 'Service & Finance Controls': 'සේවා සහ මූල්‍ය පාලන',
  'Date Wise Sales': 'දින අනුව විකුණුම්', 'Sales Period Comparison': 'කාලසීමා විකුණුම් සැසඳීම',
  'Item Wise Sales': 'භාණ්ඩ අනුව විකුණුම්', 'Cashier Performance': 'කැෂියර් කාර්යසාධනය',
  'Staff Performance Comparison': 'සේවක කාර්යසාධන සැසඳීම', 'Payment Breakdown': 'ගෙවීම් වර්ග අනුව',
  'Discount & Price Override Review': 'වට්ටම් සහ මිල වෙනස්කම් පරීක්ෂාව', 'Sales by Hour': 'පැය අනුව විකුණුම්',
  'Item Wise Profits': 'භාණ්ඩ අනුව ලාභ', 'Date Wise Profits': 'දින අනුව ලාභ',
  'Sales & Profit Analytics': 'විකුණුම් සහ ලාභ විශ්ලේෂණය', 'Sales & Profit Outlook': 'විකුණුම් සහ ලාභ පුරෝකථනය',
  'Profit & Loss Summary': 'ලාභ හා අලාභ සාරාංශය', 'Balance Sheet Overview': 'ශේෂ පත්‍ර සාරාංශය',
  'Supplier Delivery Lead Time': 'සැපයුම්කරු බෙදාහැරීමේ කාලය', 'Audit History': 'පද්ධති ක්‍රියාකාරකම් ඉතිහාසය',
  'Item': 'භාණ්ඩය', 'Product': 'නිෂ්පාදනය', 'Date': 'දිනය', 'Date & Time': 'දිනය සහ වේලාව',
  'Bills': 'බිල්පත්', 'Units Sold': 'විකුණුම් ඒකක', 'Quantity Sold': 'විකුණුම් ප්‍රමාණය',
  'Sales Value': 'විකුණුම් වටිනාකම', 'Gross Sales': 'මුළු විකුණුම්', 'Net Sales': 'ශුද්ධ විකුණුම්',
  'Recorded Profit': 'වාර්තාගත ලාභය', 'Recorded Gross Profit': 'වාර්තාගත දළ ලාභය',
  'Operating Expenses': 'මෙහෙයුම් වියදම්', 'Net Operating Result': 'ශුද්ධ මෙහෙයුම් ප්‍රතිඵලය',
  'Gross Margin %': 'දළ ලාභ ප්‍රතිශතය', 'Net Margin %': 'ශුද්ධ ලාභ ප්‍රතිශතය',
  'Sales (Bill Total)': 'විකුණුම් (බිල් එකතුව)', 'Cost Value': 'පිරිවැය වටිනාකම',
  'Profit': 'ලාභය', 'Gross Profit': 'දළ ලාභය', 'Net Profit': 'ශුද්ධ ලාභය',
  'Revenue': 'ආදායම', 'Expenses': 'වියදම්', 'Bills': 'බිල්පත්',
  'From date': 'ආරම්භක දිනය', 'To date': 'අවසන් දිනය', '7 days': 'දින 7', '30 days': 'දින 30',
  '90 days': 'දින 90', 'This month': 'මෙම මාසය', 'All time': 'සියලු කාලය',
  'Search this report...': 'මෙම වාර්තාව සොයන්න...', 'How to read this report': 'මෙම වාර්තාව කියවන්නේ කෙසේද?',
  'No report rows found': 'වාර්තා දත්ත හමු නොවීය', 'Try another date range or search term.': 'වෙනත් දිනයක් හෝ සෙවුම් වචනයක් භාවිතා කරන්න.',
  'Search the currently filtered report rows.': 'දැනට පෙරා ඇති වාර්තා දත්ත සොයන්න.',
  'Current snapshot — date range filtering is not available for this report.': 'වත්මන් තත්ත්වය පමණි — මෙම වාර්තාවට දින පරාස පෙරහනක් නොමැත.',
  'Showing': 'පෙන්වන්නේ', 'of': 'න්', 'rows': 'පේළි', 'Based on the currently stored POS records.': 'POS තුළ දැනට සුරක්ෂිත දත්ත මත පදනම් වේ.',
  'Export CSV': 'CSV ලබාගන්න', 'Export Excel': 'Excel ලබාගන්න', 'CSV (opens in Excel)': 'CSV (Excel තුළ විවෘත වේ)',
  'JSON': 'JSON', 'HTML': 'HTML', 'Print / Save PDF': 'මුද්‍රණය / PDF ලෙස සුරකින්න',
  'English': 'English', 'Sinhala': 'සිංහල', 'Language': 'භාෂාව',
  'No activity': 'ක්‍රියාකාරකම් නොමැත', 'Completed': 'සම්පූර්ණයි', 'Pending': 'අපේක්ෂිතයි',
  'Received': 'ලැබී ඇත', 'Open': 'විවෘතයි', 'Closed': 'අවසන්', 'Cash': 'මුදල්',
  'Card': 'කාඩ්පත', 'Bank': 'බැංකු', 'Mobile': 'ජංගම', 'Credit': 'ණය',
  'Total': 'එකතුව', 'Summary': 'සාරාංශය', 'Daily': 'දෛනික', 'Monthly': 'මාසික',
  'Current Period': 'තෝරාගත් කාලය', 'Previous Period': 'පෙර කාලය',
  'No data available for the selected period': 'තෝරාගත් කාලය සඳහා දත්ත නොමැත',
};

export const tReport = (value: string, language: ReportLanguage): string =>
  language === 'si' ? (translations[value] || value) : value;

export function useReportLanguage() {
  const [language, setLanguage] = useState<ReportLanguage>(() => {
    try { return localStorage.getItem('nexfix_report_language_v1') === 'si' ? 'si' : 'en'; }
    catch { return 'en'; }
  });
  useEffect(() => {
    try { localStorage.setItem('nexfix_report_language_v1', language); } catch { /* storage may be unavailable */ }
  }, [language]);
  return { language, setLanguage };
}
