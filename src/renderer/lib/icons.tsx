import type { CSSProperties } from 'react';

// Fluent System Icons, published by Microsoft under the MIT licence. Add a name here to use it.
const NAMES = import.meta.glob([
  '/../../node_modules/@fluentui/svg-icons/icons/{mail,mail_read,mail_unread,mail_inbox,calendar,calendar_day,calendar_week_start,calendar_work_week,calendar_month,calendar_add,people,person,person_add,contact_card,task_list_ltr,checkbox_checked,checkbox_unchecked,circle,checkmark_circle,archive,delete,arrow_reply,arrow_reply_all,arrow_forward,flag,flag_off,send,attach,folder,folder_add,folder_open,search,settings,add,dismiss,more_horizontal,chevron_down,chevron_right,chevron_left,chevron_up,star,star_off,tag,print,arrow_sync,arrow_undo,arrow_redo,filter,arrow_sort,arrow_sort_down,arrow_sort_up,checkmark,warning,error_circle,info,shield,shield_checkmark,shield_error,database,heart_pulse,arrow_download,arrow_upload,save,open,document,document_pdf,image,link,text_bold,text_italic,text_underline,text_strikethrough,text_bullet_list_ltr,text_number_list_ltr,text_indent_increase_ltr,text_indent_decrease_ltr,text_align_left,text_align_center,text_align_right,text_color,text_font,highlight,text_clear_formatting,signature,important,arrow_down,clock,alert,location,globe,color,paint_brush,layout_row_two,panel_left,panel_right,panel_bottom,panel_left_contract,eye,eye_off,edit,copy,drafts,mail_prohibited,mail_alert,folder_arrow_right,question_circle,home,apps,window_new,plug_disconnected,cloud_checkmark,key,book_contacts,emoji,table,note,options,broom,arrow_repeat_all,receipt,building,phone,arrow_enter,arrow_exit,navigation,lock_closed,calendar_agenda,calendar_today,calendar_arrow_right,calendar_clock,people_add,weather_sunny,task_list_add,person_delete,clipboard_paste,cut,dark_theme,link_dismiss,font_increase,font_decrease,clipboard_text_ltr,line_horizontal_1,person_mail,mail_multiple,keyboard,arrow_left,spinner_ios,history,arrow_export,arrow_import}_20_{regular,filled}.svg',
], { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

const icons = new Map(Object.entries(NAMES).map(([p, svg]) => [p.replace(/^.*\/|\.svg$/g, ''), svg.replace(/^.*?<svg[^>]*>|<\/svg>\s*$/gs, '').replace(/fill="#[0-9a-f]+"/gi, 'fill="currentColor"')]));

/** Fluent icon by name, e.g. <Icon name="mail" />. Scales to any size; takes the text colour. */
export function Icon({ name, filled, size = 20, className, style }: { name: string; filled?: boolean; size?: number; className?: string; style?: CSSProperties }) {
  const body = icons.get(`${name}_20_${filled ? 'filled' : 'regular'}`) ?? icons.get(`${name}_20_regular`) ?? '';
  if (!body) console.warn(`No icon called ${name}`);
  return <svg className={className} style={style} width={size} height={size} viewBox="0 0 20 20" fill="currentColor" aria-hidden="true" focusable="false" dangerouslySetInnerHTML={{ __html: body }} />;
}
