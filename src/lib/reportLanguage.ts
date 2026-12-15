import { useEffect, useState } from 'react';

export type ReportLanguage = 'en' | 'si';

const translations: Record<string, string> = {
  'Reports': 'වාර්තා', 'Reports & Analytics': 'වාර්තා සහ විශ්ලේෂණය', 'Report Center': 'වාර්තා මධ්‍යස්ථානය',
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
