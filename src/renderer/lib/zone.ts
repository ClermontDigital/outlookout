const winter = new Date(2026, 0, 1).getTime(), summer = new Date(2026, 6, 1).getTime();
/** Changes when the computer moves to another time zone. Date follows by itself, but a date formatter keeps the zone it was made in and has to be made again. */
export const zone = () => `${new Date(winter).getTimezoneOffset()} ${new Date(summer).getTimezoneOffset()}`;
