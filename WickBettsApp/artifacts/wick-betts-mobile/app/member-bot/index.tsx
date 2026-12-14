// "My bot" is now part of the Auto Trader. Old links (and Stripe's credit
// checkout return, /member-bot?credits=success) land there with their params.
import React from 'react';
import { Redirect, useLocalSearchParams } from 'expo-router';

export default function MemberBotRedirect() {
  const params = useLocalSearchParams<{ credits?: string }>();
  return <Redirect href={{ pathname: '/autotrader', params: params.credits ? { credits: params.credits } : {} }} />;
}
