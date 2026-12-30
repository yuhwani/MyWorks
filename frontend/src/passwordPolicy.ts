export const passwordHint = "10자 이상, 영문·숫자·특수문자 각각 하나 이상";
export const passwordPattern = String.raw`(?=.*[A-Za-z])(?=.*[0-9])(?=.*[\x21-\x2F\x3A-\x40\x5B-\x60\x7B-\x7E]).{10,128}`;
